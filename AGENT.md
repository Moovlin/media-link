# Media Link — repository overview

A single-binary, self-hosted Go app for storing links to arbitrary media (books,
articles, movies, TV, YouTube, podcasts). It exposes a JSON API at `/api/v1/*`
plus a server-rendered web UI, with SQLite as the default store and optional
Postgres. No JS build step: templates and assets are embedded with `go:embed`.

## Layout

- `cmd/medialink/` — CLI entrypoint (`serve`, `migrate`, `token`, `healthcheck`).
- `internal/config/` — `MEDIALINK_*` environment parsing, validation, DSN assembly.
- `internal/model/` — domain types shared by all layers.
- `internal/auth/` — principal, token generation/hashing, auth middleware.
- `internal/store/` — `Store` interface, migrations, SQL dialects; backends in
  `opener/`, `sqlite/`, `postgres/`, and shared `sqlstore/`.
- `internal/api/` — router (`server.go`) plus `handlers/` and `dto/`.
- `internal/metadata/` — OpenGraph/Twitter + YouTube oEmbed fetcher with SSRF guards.
- `internal/httpx/` — shared HTTP/JSON and RFC 9457 problem helpers.
- `internal/web/` — `html/template` UI handler and embedded assets under `web/`.
- `migrations/` — embedded, versioned SQL for both dialects.
- `bin/` and `data/` — generated build output and runtime SQLite DB (gitignored).

## Working on this repo

- Build/test: `make build`, `make test`, `make vet`, `make fmt`, `make tidy`.
- Module path is `github.com/media-link/media-link`; Go 1.25; dependencies are
  `google/uuid`, `pgx/v5`, `x/net`, `modernc.org/sqlite`.
- Configuration is exclusively via `MEDIALINK_` env vars — see
  `internal/config/config.go` and the README for the full list.
- All persistence goes through the `store.Store` interface; SQL is written once
  in `sqlstore` and adapted by `store.Dialect` (`?` → `$n` for Postgres).
- Handlers depend only on `auth.Principal` in the request context, not on a
  specific auth mechanism.
- Deployment: `compose.yaml` (default), `compose.postgres.yaml` (opt-in
  Postgres), `compose.dev.yaml` (dev-only live-rebuild watcher); docs in
  `README.md` / `PLAN.md` / `PLAN_WEBUI.md`.
