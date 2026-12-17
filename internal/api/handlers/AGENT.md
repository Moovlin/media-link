# internal/api/handlers

Implementations of the `/api/v1` endpoints. `Handler` holds the store, metadata
fetcher, config and logger; `New()` constructs it.

- `handler.go` — shared plumbing: `decodeJSON` (1 MiB body cap), `writeValidation`,
  `writeStoreError` (maps `store.ErrNotFound` → 404), `applyMetadata` (a thin
  wrapper over `metadata.Apply`, which fills empty title/description/thumbnail,
  or replaces them when overwrite is requested),
  `enrichOnCreate` (optional fetch-on-create), `timestampNow`, `splitValues`
  (repeatable/comma-separated filter params).
- `changes.go` — `Changes` (`GET /api/v1/changes`) answers
  `{"token": "..."}` for the web UI's cross-tab poll, and `stampChangeToken` puts the
  same value in the `X-Change-Token` header of every successful mutation. A stamp
  failure only logs: the client's fallback covers it.
- `items.go` — CreateItem, ListItems (filters + cursor pagination), GetItem,
  ReplaceItem (PUT), PatchItem (PATCH with `Optional` fields), DeleteItem (204).
- `tags.go` — ListTags (with item counts), CreateTag, RenameTag, DeleteTag.
- `queue.go` — the watch queue: ListQueue (`{"entries":[...],"count":N}`, with
  `?include_consumed=true` for the history), CreateQueueEntry (409 when the item
  is already queued), NextQueueEntry (consumes the head; 404 on an empty queue),
  ReorderQueueEntry (400 for a negative position or a consumed entry),
  DeleteQueueEntry (204) and RestoreQueueEntry. Consuming sets the item's status
  to `done` unless `QUEUE_MARK_DONE` is turned off (it is on by default).
- `metadata.go` — FetchMetadata (returns metadata, or saves title/description/
  thumbnail onto an item when `item_id` is supplied, honoring `overwrite`);
  maps fetcher sentinel errors to 503/422/415/504/502; `FetchMetadataDisabled`
  reports the `/version` flag.
- `ratelimit.go` — fixed-window per-principal limiter for fetches (429 + Retry-After).
- `stats.go` — GetStats.
- `oidc.go` — `OIDCHandlers`: `Login` (state, nonce, PKCE, sanitized return
  cookie), `Callback` (state exchange, ID token + nonce verification, userinfo,
  session creation, cookie), `Logout` (session deletion, provider end-session
  redirect). Logs structured auth audit events with outcome and the network
  identity of the caller (`ip`, `peer_ip`, `xff`, `xff_trusted`, `user_agent`),
  resolved through `clientip.Resolver` so a forged `X-Forwarded-For` is
  recorded rather than believed.
- `me.go` — returns the authenticated principal (`subject`, `source`, `scopes`)
  from the request context.

Handlers never depend on how auth was obtained — only on `auth.Principal`. All
output goes through `httpx.WriteJSON` / problem helpers.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
