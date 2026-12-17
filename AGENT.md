# Media Link — repository overview

A single-binary, self-hosted Go app for storing links to arbitrary media (books,
articles, movies, TV, YouTube, podcasts). It exposes a JSON API at `/api/v1/*`
plus a server-rendered web UI, with SQLite as the default store and optional
Postgres. No JS build step: templates and assets are embedded with `go:embed`.

## Layout

- `cmd/medialink/` — CLI entrypoint (`serve`, `migrate`, `token`, `re-enrich`,
  `healthcheck`).
- `internal/config/` — `MEDIALINK_*` environment parsing, validation, DSN assembly.
- `internal/model/` — domain types shared by all layers.
- `internal/auth/` — principal, token generation/hashing, auth middleware
  (token, OIDC session cookie, trusted proxy), optional auth and CSRF guard.
- `internal/clientip/` — request IP resolution for audit logs: the socket peer,
  the raw `X-Forwarded-For` chain and the attributed client address, with
  forwarded headers believed only for trusted proxies.
- `internal/oidc/` — OIDC authorization-code client with PKCE, ID token
  verification and userinfo/end-session helpers.
- `internal/store/` — `Store` interface, migrations, SQL dialects; backends in
  `opener/`, `sqlite/`, `postgres/`, and shared `sqlstore/`. Includes revocable
  server-side sessions.
- `internal/api/` — router (`server.go`) plus `handlers/` and `dto/`; mounts
  `/auth/oidc/*` when the OIDC strategy is enabled.
- `internal/metadata/` — OpenGraph/Twitter + YouTube oEmbed fetcher with SSRF guards.
- `internal/reenrich/` — bulk metadata backfill for existing items
  (`medialink re-enrich`), with per-reason failure accounting.
- `internal/netguard/` — shared SSRF guard used by the metadata and feed
  fetchers: URL validation, public-address checks, dial control and redirect
  re-validation, with the allowed-port policy a parameter.
- `internal/feed/` — RSS/Atom parser, conditional-GET fetcher and poll loop that
  turns new feed entries into items.
- `internal/notify/` — inbox-threshold watcher that posts a JSON webhook when
  the untriaged count crosses the threshold.
- `internal/httpx/` — shared HTTP/JSON and RFC 9457 problem helpers.
- `internal/web/` — `html/template` UI handler and embedded assets under `web/`.
- `migrations/` — embedded, versioned SQL for both dialects.
- `bin/` and `data/` — generated build output and runtime SQLite DB (gitignored).

## Temporary files

Any scratch, intermediate or short-lived artifact that only needs to exist for
the duration of a task (temp databases, downloaded fixtures, scratch scripts,
logs, build intermediates) belongs under `/tmp/media-link/`, never elsewhere
in the filesystem — not in the repository, not in `bin/`, not in `data/`, and
not in a bare `/tmp/<something-else>` path. Create the directory if it does
not exist and clean up what you no longer need when the task ends.

Persistent, user-facing state (the runtime SQLite DB in `data/`, the built
binary in `bin/`) stays where it is; the rule covers temporary usage only.

## Working on this repo

- Build/test: `make build`, `make test`, `make vet`, `make fmt`, `make tidy`.
- **Run only the tests your change affects**: `make test-affected` (see
  `scripts/affected/README.md`). It compares the working tree with `HEAD`,
  selects the affected Go packages and JS tests, and reports any changed file
  it could not map to a test. `make test` still runs the whole suite; the
  affected-tests tool never does that on its own.
- Module path is `github.com/media-link/media-link`; Go 1.25; dependencies are
  `google/uuid`, `pgx/v5`, `x/net`, `modernc.org/sqlite`, `coreos/go-oidc/v3`
  and `golang.org/x/oauth2`.
- Configuration is exclusively via `MEDIALINK_` env vars — see
  `internal/config/config.go` and the README for the full list.
- All persistence goes through the `store.Store` interface; SQL is written once
  in `sqlstore` and adapted by `store.Dialect` (`?` → `$n` for Postgres).
- Handlers depend only on `auth.Principal` in the request context, not on a
  specific auth mechanism. OIDC code + PKCE flow lives in `internal/oidc`; the
  browser-facing endpoints are in `internal/api/handlers/oidc.go`.
- Auth strategies are `token`, `oidc` (Pocket ID) and `proxy`; API tokens remain
  valid alongside OIDC sessions.
- Deployment: `compose.yaml` (default), `compose.postgres.yaml` (opt-in
  Postgres), `compose.dev.yaml` (dev-only live-rebuild watcher),
  `deploy/compose.aiven.yaml` (Aiven Runtime manifest, using the app
  Dockerfile in `deploy/medialink/` plus wrapper Dockerfiles in
  `deploy/pocketid/` and `deploy/cloudflared/`); docs in
  `README.md` / `PLAN.md` / `PLAN_WEBUI.md`; passkey/OIDC setup, security and
  verification in `docs/auth.md`; Aiven Runtime deployment in `docs/aiven.md`;
  feature ideas in `docs/ideas/` (one file per idea, grouped by time window);
  secret-free env template in `.env.example`.
