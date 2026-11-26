# Media Link — Implementation Plan

## Overview

Build a self-hosted CRUD app for storing links to arbitrary media (books, articles, movies, TV shows, YouTube videos, etc.) in Go. The first release is a JSON API plus a small containerized server; a lightweight web UI comes later. Designed for containers from day one, with SQLite as the default store and Postgres support for cloud deployments.

## Confirmed decisions

| Area | Decision |
|---|---|
| Language | Go (single binary) |
| Interface | JSON API only in v1; reserve `web/` for a later server-rendered/htmx UI |
| Auth | DB-backed API tokens, native OIDC/passkey sign-in (Pocket ID) and proxy-header auth behind Cloudflare Tunnel; middleware chain keeps handlers credential-agnostic |
| Ownership | Single shared library in v1; tokens carry a `subject` field so per-user scoping can be added later |
| Storage | SQLite (default) + Postgres (opt-in), behind one `Store` interface |
| Postgres config | Both discrete env vars and a full `MEDIALINK_PG_URL`, with discrete vars overriding URL components |
| Secrets | Env vars only in v1 (no `_FILE` secret variants) |
| Extras | Tags + filtering/search, status + rating, on-demand metadata auto-fetch, authenticated statistics endpoint |

## Repository layout

```
cmd/medialink/main.go              # serve / migrate / token / healthcheck commands
internal/
  config/                          # env parsing, defaults, validation, DSN assembly
  model/                           # Item, Tag, Token, Stats, Page types
  auth/
    principal.go                   # Principal{ID, Subject, Source, Scopes}
    token.go                       # random token generation + SHA-256 hashing
    middleware.go                  # strategy chain: token -> proxy -> oidc(stub)
  store/
    store.go                       # Store interface (items, tags, tokens, stats)
    migrate.go                     # embedded versioned SQL runner
    dialect.go                     # placeholders, upsert, timestamp handling
    sqlite/                        # modernc.org/sqlite implementation
    postgres/                      # pgx/v5 implementation
  api/
    server.go                      # router, error mapping, graceful shutdown
    handlers/                      # items.go, tags.go, metadata.go, stats.go
    dto/                           # request/response structs
    problem.go                     # RFC 9457 application/problem+json
  metadata/
    fetcher.go                     # Fetcher interface + orchestration
    opengraph.go                   # og:/twitter: meta parsing via x/net/html
    youtube.go                     # YouTube oEmbed
    ssrf.go                        # DNS/IP validation, redirect policy, limits
migrations/{sqlite,postgres}/0001_init.up.sql
web/                               # reserved for later UI (go:embed)
Dockerfile, compose.yaml, .dockerignore, Makefile, README.md, PLAN.md
```

## Data model

| Table | Key fields |
|---|---|
| `media_items` | `id` UUID TEXT PK, `title`, `url`, `media_type` (slug), `status` (`planned` / `in_progress` / `done` / `archived`), `rating` 1–5 nullable, `notes`, `description`, `thumbnail_url`, `metadata` JSON-as-TEXT (default `{}`), `fetched_at`, `created_at`, `updated_at` |
| `tags` | `id` UUID PK, `name` unique (normalized lowercase), `created_at` |
| `media_tags` | composite PK (`media_item_id`, `tag_id`), cascading FKs |
| `api_tokens` | `id`, `name`, `token_hash` unique, `prefix` (first 8 chars, for display), `subject`, `scopes` JSON, `created_at`, `last_used_at`, `revoked_at` |
| `schema_migrations` | `version` PK, `applied_at` |

Timestamps are stored as RFC3339Nano UTC TEXT in both dialects to avoid SQLite/Postgres driver quirks. JSON metadata is stored as TEXT and decoded in Go, avoiding dialect-specific JSON operators in v1.

## API surface (`/api/v1`)

- **Items**: `POST /items`, `GET /items` with filters `q`, `type`, `tag` (repeatable), `status`, `min_rating`, `max_rating`, `sort`, and cursor pagination; `GET`, `PATCH`, `PUT`, `DELETE /items/{id}`
- **Tags**: `GET`, `POST /tags`; `PATCH`, `DELETE /tags/{id}`. Tags are auto-created when referenced on item create.
- **Metadata**: `POST /metadata/fetch` with `{url, item_id?}` → `{title, description, thumbnail_url, site_name, type, embed_url}`; optionally persists to an item.
- **Stats**: `GET /stats` → total items, counts by type/status/tag, average rating, added-in-last-7/30-days. Authenticated; a config flag can make it public later.
- **Ops**: `GET /healthz` (liveness, no auth), `GET /readyz` (DB ping), `GET /version`

Validation: absolute http(s) URL, rating bounds, media-type slug, tag normalization, 1 MiB max request body. Errors use RFC 9457 Problem Details (`application/problem+json`).

## Auth design

- **Token mode (default)**: `Authorization: Bearer <token>`; SHA-256 hash lookup, revoked check, throttled `last_used_at` update. CLI: `medialink token create --name x`, `token list`, `token revoke <prefix>`. Raw token shown once; only the hash is stored.
- **Proxy mode**: `AUTH_STRATEGIES=token,proxy` with configurable trusted headers (`Remote-User`, `X-Forwarded-User`) and a required `TRUSTED_PROXIES` CIDR allowlist to prevent header spoofing. This is the bridge for Cloudflare tunnel + Pocket ID (e.g. via oauth2-proxy/forward-auth).
- **OIDC (implemented)**: confidential client in `internal/oidc` — authorization code + PKCE, discovery/JWKS, ID token signature/issuer/audience/expiry/nonce verification — with revocable DB-backed sessions in `internal/store` and `/auth/oidc/login|callback|logout` routes. Handlers still depend only on `auth.Principal` and never change. Full deployment details in `docs/auth.md` and the README's "Cloudflare Tunnel and Pocket ID" section.

## Metadata fetching

Generic OpenGraph/Twitter-card parsing plus YouTube oEmbed (no API key). Hardened: http(s) only, DNS resolution with rejection of private/loopback/link-local IPs, max 3 redirects with re-validation at each hop, 5s timeout, 1 MiB body cap, custom User-Agent. Config: `MEDIALINK_METADATA_FETCH_ENABLED`, `MEDIALINK_METADATA_FETCH_ON_CREATE` (default false — fetch is explicit unless enabled), timeout and body-size limits.

## Finalized database configuration

**SQLite (default):**
```
MEDIALINK_DB_DRIVER=sqlite
MEDIALINK_DB_DSN=/data/medialink.db
```

**Postgres — discrete vars:**
```
MEDIALINK_DB_DRIVER=postgres
MEDIALINK_PG_HOST, MEDIALINK_PG_PORT (5432), MEDIALINK_PG_DATABASE
MEDIALINK_PG_USER, MEDIALINK_PG_PASSWORD
MEDIALINK_PG_SSLMODE (default: require)
MEDIALINK_DB_MAX_OPEN_CONNS, MEDIALINK_DB_MAX_IDLE_CONNS, MEDIALINK_DB_CONN_MAX_LIFETIME
```

**Postgres — cloud URL:**
```
MEDIALINK_PG_URL=postgres://user:pass@host:5432/db?sslmode=require
```

**Precedence:** parse `MEDIALINK_PG_URL` as the base when present, then let explicitly-set discrete vars override individual components (host, port, database, user, password, sslmode). Extra query parameters from the URL (e.g. `sslrootcert`, cloud proxy options) are preserved and passed through to pgx. Without a URL, host/database/user are required and password is required.

**Safety:** DSN assembled with `url.URL` so special characters in passwords are escaped correctly; password redacted from all logs and diagnostics; `compose.yaml` uses `${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}` interpolation with no baked-in defaults; `/readyz` performs a real DB ping so bad cloud credentials surface as unhealthy rather than silent failures. Missing required values fail fast at startup with a message naming the absent keys, never their values.

**Drivers:** `modernc.org/sqlite` (pure Go, no CGO) and `github.com/jackc/pgx/v5/stdlib`. One `Store` interface, dialect-aware SQL for placeholders/upserts, and embedded per-dialect migrations applied at startup or via `medialink migrate`.

## Container packaging

- Multi-stage Dockerfile: `golang:1.25-alpine` builder with `CGO_ENABLED=0` → `gcr.io/distroless/static-debian12:nonroot` final image with CA certificates (needed for HTTPS metadata fetch). Pre-create `/data` and chown it to UID 65532.
- `HEALTHCHECK CMD ["medialink", "healthcheck"]` — a loopback GET implemented by the binary itself, since distroless has no shell/curl.
- `compose.yaml`: SQLite service by default with a named volume on `/data` and `8080:8080`; Postgres as an opt-in `--profile postgres` service with its own volume and healthcheck, all credentials supplied via `${...}` env interpolation.
- Graceful SIGTERM/SIGINT shutdown with a 10s drain via `http.Server.Shutdown`, then close the DB.

## Testing and documentation

- Unit tests: config parsing/DSN assembly, token hashing, validation, metadata parsers, SSRF checks, dialect SQL.
- Integration tests: full API against a temp-file SQLite DB via `httptest` — CRUD, filters, tags, stats, auth, error shapes. Postgres integration tests behind `//go:build integration` using testcontainers.
- README: quickstart, token CLI usage, API examples, complete env var reference, container deployment, Cloudflare tunnel + Pocket ID wiring, cloud Postgres examples (Supabase/Neon/Cloud SQL style URLs), and backup/restore procedures.

## Build order

1. Skeleton: `go.mod`, config, logging, `serve`/`healthcheck`, health endpoints, graceful shutdown, Dockerfile + compose scaffolding
2. Models, migrations, `Store` interface, SQLite implementation
3. Token store, CLI commands, auth middleware
4. Items and tags API with filters, search, and pagination
5. Metadata fetcher, fetch endpoint, fetch-on-create flag
6. Statistics endpoint
7. Postgres implementation, compose profile, env-based credentials, integration test path
8. Polish: tests, CI, README, backup docs

## Addendum: passkey protection (implemented)

The passkey-protection plan (`~/.opencode/plan/passkey-protection.md`) is now
implemented: Cloudflare Tunnel routes for `media.oonraid.com` and
`auth.oonraid.com`, a `pocketid` service with two enrolled passkeys, and a
native OIDC strategy in Media Link (PKCE, ID token verification, DB-backed
sessions, CSRF guard, audit logging). `ml_` tokens and trusted-proxy auth remain
valid alongside OIDC.

Documentation lives in `README.md` ("Configuration" and "Cloudflare Tunnel and
Pocket ID"), `docs/auth.md` (full setup, local development, security, recovery
and verification checklist), `.env.example` (secret-free template) and the
per-package `AGENT.md` files. The deployment phases were verified separately;
`docs/auth.md` §9 lists the checks that keep these docs in sync with the code.
