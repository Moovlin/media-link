# internal/api

Wires the HTTP router, auth middleware, JSON handlers and web UI into one
handler tree.

- `server.go` — `New()` builds the mux: public `GET /healthz`, `/readyz` (DB
  ping), `/version` (build info, db driver, auth strategies, metadata flag,
  `ui_base_path`); protected `/api/v1/*` routes wrapped in
  `authenticator.CSRF(authenticator.Middleware(...))` — including
  `GET /api/v1/changes`, the cross-tab sync poll (a GET, so CSRF does not apply
  to it); `/api/v1/stats` is public
  only when `MEDIALINK_STATS_PUBLIC=true`. When an OIDC client is supplied,
  mounts `/auth/oidc/login`, `/auth/oidc/callback` and
  `POST /auth/oidc/logout` under `authenticator.OptionalAuth`, with CSRF on the
  logout POST. Mounts the embedded UI handler and `/static/` file server, and
  optionally wraps everything under `MEDIALINK_UI_BASE_PATH` (`wrapBasePrefix`).
  Also contains `requestLogger` (skips health probes) and `requestIDMiddleware`.
- `requestLogger` logs one line per request with `method`, `path`, `status`,
  `duration_ms`, `request_id` and the network identity of the caller:
  `peer_ip` (the socket address, the only value the client cannot forge),
  `client_ip` (the attributed address), `xff_trusted` (whether the forwarded
  header was believed), plus `xff`, `user_agent`, `referer` and `origin` when
  present. A 401/403 is logged at WARN, a 5xx at ERROR, the rest at INFO.
  Addresses come from `clientip.Resolver`, so `X-Forwarded-For` is only
  believed when the peer is in `MEDIALINK_TRUSTED_PROXIES`.
- `requestid.go` — `requestIDMiddleware` assigns a correlation id to every
  request, reusing an inbound `X-Request-Id` when present and otherwise
  generating a UUID. It wraps `requestLogger` from the outside so the
  request the logger sees already carries the id in its context;
  `RequestID(r)` reads it back.
- `staticCacheControl` wraps the `/static/` file server with an explicit
  `Cache-Control`: versioned URLs (`?v=…`, which the UI's `asset` template
  helper derives from the embedded bytes) get
  `public, max-age=31536000, immutable`, and unversioned ones get
  `public, max-age=3600, must-revalidate`. Without the header Go's file server
  sends none, so browsers heuristically cache assets and a redeploy serves stale
  JavaScript to every open tab.
- `Server.Handler` is the top-level `http.Handler` consumed by `cmd/medialink`.
- `Version` (default `"dev"`) is overridden at build time via `-ldflags`.
- `api_test.go` — integration tests over a temp SQLite DB via `httptest`:
  auth-required routes, item lifecycle, validation, filters/pagination, tags &
  stats, public health endpoints, `/me`, `tag_ids`, base-path routing, static
  assets and their cache policy, and the change-token contract (every mutation
  moves it and reports it in `X-Change-Token`; a failed write reports nothing).

Request bodies and validation live in `dto/`; endpoint implementations in
`handlers/`. Errors are RFC 9457 `application/problem+json` via `httpx`.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
