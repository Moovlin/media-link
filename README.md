# Media Link

A small, self-hosted CRUD API for storing links to arbitrary media — books, articles, movies, TV shows, YouTube videos, podcasts, and anything else with a URL. One Go binary, no JS build step, SQLite by default, optional Postgres, designed to run in a container.

## Features

- Create, read, update and delete media items with tags, status, rating and free-form JSON metadata
- Filtering by query text, media type, tag, status and rating, with cursor pagination
- On-demand metadata enrichment via OpenGraph/Twitter cards and YouTube oEmbed (no API key required)
- Optional fetch-on-create
- Statistics endpoint with counts by type/status/tag, average rating and recent additions
- API tokens with hashed storage and a CLI for create/list/revoke
- Auth abstraction ready for reverse-proxy header auth (Cloudflare Tunnel + Pocket ID) and native OIDC later
- SQLite (pure Go driver) or Postgres (pgx), embedded migrations applied on startup
- RFC 9457 problem details for errors, health/ready/version endpoints, graceful shutdown

## Quick start (Docker)

```bash
docker compose up -d --build

# Create the first API token (raw value is shown once)
docker compose exec medialink medialink token create --name my-laptop

# Check it works
curl -H "Authorization: Bearer ml_..." http://localhost:8080/api/v1/items
```

The SQLite database lives in the named volume `medialink-data` at `/data/medialink.db`. The final image is distroless and nonroot (UID 65532). The container's `HEALTHCHECK` uses the binary's own `medialink healthcheck` command.

To run the binary locally instead:

```bash
make build
./bin/medialink token create --name local
./bin/medialink serve
```

The default local DSN is `data/medialink.db`.

## API

All `/api/v1/*` routes require `Authorization: Bearer <token>`. Health endpoints do not.

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/v1/items` | Create an item |
| `GET` | `/api/v1/items` | List/filter items |
| `GET` | `/api/v1/items/{id}` | Get one item |
| `PUT` | `/api/v1/items/{id}` | Replace an item |
| `PATCH` | `/api/v1/items/{id}` | Partially update an item (`rating: null` clears it) |
| `DELETE` | `/api/v1/items/{id}` | Delete an item |
| `GET` | `/api/v1/tags` | List tags with item counts |
| `POST` | `/api/v1/tags` | Create a tag |
| `PATCH` | `/api/v1/tags/{id}` | Rename a tag |
| `DELETE` | `/api/v1/tags/{id}` | Delete a tag |
| `POST` | `/api/v1/metadata/fetch` | Fetch metadata for a URL |
| `GET` | `/api/v1/stats` | Statistics (authenticated unless `MEDIALINK_STATS_PUBLIC=true`) |
| `GET` | `/healthz`, `/readyz`, `/version` | Liveness, DB readiness, build info |

### Create an item

```bash
curl -X POST http://localhost:8080/api/v1/items \
  -H "Authorization: Bearer ml_..." \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Dune",
    "url": "https://en.wikipedia.org/wiki/Dune_(novel)",
    "media_type": "book",
    "status": "done",
    "rating": 5,
    "notes": "Re-read in 2026",
    "tags": ["sci-fi", "favorites"],
    "metadata": {"author": "Frank Herbert"}
  }'
```

`media_type` is a free-form lowercase slug (`book`, `movie`, `youtube_video`, `article`, ...); `status` is one of `planned`, `in_progress`, `done`, `archived`; `rating` is 1–5 or `null`.

### List and filter

```
GET /api/v1/items?q=dune&type=book,movie&tag=sci-fi&status=done&min_rating=4&sort=created_at&order=desc&limit=20
```

Repeatable/comma-separated `type`, `status` and `tag` filters are supported. Responses are cursor paginated:

```json
{
  "items": [ ... ],
  "next_cursor": "eyJ2Ijoi...",
  "has_more": true,
  "limit": 20
}
```

Pass `next_cursor` back as `?cursor=...`. Supported sort keys: `created_at`, `updated_at`, `title`, `rating`.

### Metadata fetch

```bash
curl -X POST http://localhost:8080/api/v1/metadata/fetch \
  -H "Authorization: Bearer ml_..." \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"}'
```

Returns `{title, description, thumbnail_url, site_name, suggested_type, embed_url, source}`, where `source` is the extraction strategy that produced the title (`jsonld`, `opengraph`, `twitter`, `meta`, `html` or a provider such as `youtube`). Title and description are extracted in that order of preference, with YouTube oEmbed merged in first and a `<title>`/`<h1>`/first-paragraph fallback. Charset is decoded and non-UTF-8 pages are supported.

Add `"item_id": "<uuid>"` to save the result onto an existing item and return the updated item instead. Empty title, description and thumbnail are filled; set `"overwrite": true` to replace values that already exist (or set `MEDIALINK_METADATA_FETCH_OVERWRITE=true` to make that the default). Create, replace and patch requests also accept a `description` field.

Fetching is SSRF-hardened: http(s) only, no credentials in URLs, ports 80/443 only, DNS results and every dial target must be public, at most 3 redirects (re-validated each hop), 5s timeout and a 1 MiB body cap. Results are cached for `MEDIALINK_METADATA_CACHE_TTL` with request coalescing, a global concurrency cap and a per-token rate limit; failures are never cached. Extraction relies on server-rendered HTML and structured data, so fully client-rendered pages may not yield metadata.

### Statistics

```bash
curl -H "Authorization: Bearer ml_..." http://localhost:8080/api/v1/stats
```

```json
{
  "total_items": 42,
  "total_tags": 8,
  "by_type": [{"value": "book", "count": 12}],
  "by_status": [{"value": "done", "count": 20}],
  "by_tag": [{"value": "favorites", "count": 6}],
  "average_rating": 4.1,
  "rated_items": 30,
  "added_last_7_days": 3,
  "added_last_30_days": 11
}
```

Errors use `application/problem+json` with `type`, `title`, `status` and `detail` fields.

## Token management

Tokens are random `ml_...` strings. Only their SHA-256 hash and an 8-character display prefix are stored.

```bash
medialink token create --name laptop --subject me@example.com
medialink token list
medialink token revoke ml_a1b2c3   # prefix or full ID
```

For containers: `docker compose exec medialink medialink token create --name ...`.

## Configuration

Every variable is prefixed `MEDIALINK_`.

### General

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `8080` | Bind port |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `LOG_FORMAT` | `text` | `text` or `json` |
| `AUTH_STRATEGIES` | `token` | Comma-separated: `token`, `proxy` |
| `TRUSTED_PROXIES` | — | CIDRs trusted for proxy auth (required if `proxy` enabled) |
| `PROXY_USER_HEADERS` | `Remote-User,X-Forwarded-User` | Headers read from a trusted proxy |
| `METADATA_FETCH_ENABLED` | `true` | Enable the fetch endpoint |
| `METADATA_FETCH_ON_CREATE` | `false` | Enrich automatically when creating items |
| `METADATA_FETCH_OVERWRITE` | `false` | Replace existing title/description/thumbnail on fetch |
| `METADATA_FETCH_TIMEOUT` | `5s` | Per-fetch timeout |
| `METADATA_MAX_BODY_BYTES` | `1048576` | Max fetched response size |
| `METADATA_CACHE_TTL` | `10m` | Cache duration for successful fetches |
| `METADATA_MAX_CONCURRENCY` | `4` | Simultaneous page fetches |
| `METADATA_RATE_LIMIT_PER_MINUTE` | `30` | Fetch requests allowed per token per minute |
| `STATS_PUBLIC` | `false` | Allow unauthenticated `/api/v1/stats` |

### SQLite

| Variable | Default |
|---|---|
| `DB_DRIVER` | `sqlite` |
| `DB_DSN` | `data/medialink.db` (container: `/data/medialink.db`) |

### Postgres

| Variable | Default | Description |
|---|---|---|
| `PG_URL` | — | Full provider connection URL (`postgres://...` or `postgresql://...`) |
| `PG_HOST` | — | Host (required when no URL) |
| `PG_PORT` | `5432` | Port |
| `PG_DATABASE` | — | Database name (required when no URL) |
| `PG_USER` | — | User (required when no URL) |
| `PG_PASSWORD` | — | Password (required when no URL) |
| `PG_SSLMODE` | `require` | TLS mode; URL query params such as `sslrootcert` are preserved |
| `DB_MAX_OPEN_CONNS` | `4` | Pool size |
| `DB_MAX_IDLE_CONNS` | `2` | Idle connections |
| `DB_CONN_MAX_LIFETIME` | `30m` | Max connection lifetime |

When both `PG_URL` and discrete variables are supplied, the discrete variables override those components of the URL. Passwords are escaped correctly and redacted from logs. Missing required values fail startup with a message naming the absent keys.

### Local Postgres

```bash
POSTGRES_USER=medialink POSTGRES_PASSWORD=choose-one \
  docker compose -f compose.yaml -f compose.postgres.yaml up -d --build
```

### Cloud Postgres

Put credentials in `.env` (never in the image) and use the single compose file:

```bash
MEDIALINK_DB_DRIVER=postgres \
MEDIALINK_PG_URL='postgres://user:password@db.example.com:5432/medialink?sslmode=require' \
docker compose up -d --build
```

The same works with discrete `MEDIALINK_PG_HOST` / `PG_DATABASE` / `PG_USER` / `PG_PASSWORD` variables. TLS is required by default; set `sslmode=disable` only for a trusted local network.

## Cloudflare Tunnel and Pocket ID

Auth is a middleware chain over an `auth.Principal`, so handlers never depend on the credential mechanism. To put Media Link behind Cloudflare Tunnel with Pocket ID (or oauth2-proxy) doing the login:

1. Let your proxy/forward-auth layer authenticate the user.
2. Have it send a trusted identity header, e.g. `Remote-User: user@example.com`.
3. Configure Media Link to trust only your proxy's address:

```bash
MEDIALINK_AUTH_STRATEGIES=token,proxy
MEDIALINK_TRUSTED_PROXIES=127.0.0.1/32,10.0.0.0/8
MEDIALINK_PROXY_USER_HEADERS=Remote-User,X-Forwarded-User
```

Token auth still works alongside proxy auth. If no trusted header or token is present, requests get a 401. The proxy trust list is mandatory when proxy auth is enabled, which prevents header spoofing from untrusted clients. Native OIDC can be added later as another strategy without changing handlers.

## Backups

- **SQLite**: stop the container, copy `/data/medialink.db` from the volume (or use `docker compose exec` with `sqlite3 .backup`). The WAL/SHM files are recreated from the main DB.
- **Postgres**: use `pg_dump` against the configured database.

## Development

```bash
make test     # go test ./...
make vet      # go vet ./...
make fmt      # gofmt
make tidy     # go mod tidy
make build    # binary at bin/medialink
```

Tests use a temporary SQLite database and cover CRUD, validation, filters/pagination, tags, stats, auth and metadata parsing. Postgres integration tests are planned behind an `//go:build integration` tag.

### Live reload while developing

For local iteration, rebuild the container automatically whenever you edit Go
source, templates/static assets, or migrations. This uses Docker Compose's
native `develop.watch` (Compose v2.22+); the local setup has v5.3.1.

```bash
make docker-watch   # builds, starts, and watches in one foreground command
```

Prefer two terminals if you want the service running in the background too:

```bash
docker compose -f compose.yaml -f compose.dev.yaml up -d
docker compose -f compose.yaml -f compose.dev.yaml watch
```

`compose.dev.yaml` (a dev-only override, never pushed to production) watches
`./cmd`, `./internal`, `./migrations`, `go.mod`, `go.sum`, and `Dockerfile` and
rebuilds on any change. Changes trigger a rebuild rather than a file sync because
templates and static assets are embedded into the binary with `go:embed`, so a
running container can't pick them up without recompiling. The SQLite database
lives in the `medialink-data` named volume and therefore persists across
rebuilds. The dev override also sets `MEDIALINK_LOG_LEVEL=debug`. Stop with
Ctrl-C, then `make docker-dev-down` (use `docker compose -f compose.yaml -f
compose.dev.yaml down -v` to also delete the dev database).

## Layout

```
cmd/medialink/            CLI entrypoint
internal/api/             Router, handlers, request DTOs
internal/auth/            Principal, tokens, middleware
internal/config/          Env parsing and DSN assembly
internal/metadata/        Fetcher, OpenGraph parser, YouTube oEmbed, SSRF checks
internal/model/           Domain types
internal/store/           Store interface, migrations, dialects, SQL implementation
migrations/{sqlite,postgres}/  Embedded schema migrations
```

See `PLAN.md` for the original implementation plan and design decisions.
