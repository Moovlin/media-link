# internal/api

Wires the HTTP router, auth middleware, JSON handlers and web UI into one
handler tree.

- `server.go` — `New()` builds the mux: public `GET /healthz`, `/readyz` (DB
  ping), `/version` (build info, db driver, auth strategies, metadata flag,
  `ui_base_path`); protected `/api/v1/*` routes wrapped in
  `authenticator.Middleware`; `/api/v1/stats` is public only when
  `MEDIALINK_STATS_PUBLIC=true`. Mounts the embedded UI handler and `/static/`
  file server, and optionally wraps everything under `MEDIALINK_UI_BASE_PATH`
  (`wrapBasePrefix`). Also contains `requestLogger` (skips health probes).
- `Server.Handler` is the top-level `http.Handler` consumed by `cmd/medialink`.
- `Version` (default `"dev"`) is overridden at build time via `-ldflags`.
- `api_test.go` — integration tests over a temp SQLite DB via `httptest`:
  auth-required routes, item lifecycle, validation, filters/pagination, tags &
  stats, public health endpoints, `/me`, `tag_ids`, base-path routing and static
  assets.

Request bodies and validation live in `dto/`; endpoint implementations in
`handlers/`. Errors are RFC 9457 `application/problem+json` via `httpx`.
