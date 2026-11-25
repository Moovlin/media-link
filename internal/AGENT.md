# internal/

All application code lives here (Go's `internal/` visibility rule keeps it private
to this module). Package dependency flow, roughly:

```
cmd/medialink → config, auth, metadata, store/opener, api
api → handlers → dto, httpx, metadata, model, store
auth → config, httpx, model, store
store/opener → config, store, sqlite, postgres, sqlstore
web → config, auth  (embedded templates/assets)
```

Packages:

- `config/` — env loading/validation and Postgres DSN assembly.
- `model/` — domain types (Item, Tag, Token, Stats, Page, ItemFilter, Metadata).
- `auth/` — Principal abstraction, token hashing, middleware strategies.
- `store/` — persistence interface, dialect rewriting, migrations; backend
  packages `opener/`, `sqlite/`, `postgres/`, and the shared `sqlstore/`.
- `api/` — HTTP router and `handlers/` + `dto/`.
- `metadata/` — URL enrichment (OpenGraph/Twitter, YouTube oEmbed) + SSRF guards.
- `httpx/` — JSON/problem+json writer helpers shared by API and auth.
- `web/` — server-rendered UI handler and embedded assets.

Tests are colocated as `*_test.go` files; run them all with `make test`.
