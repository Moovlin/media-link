# Media Link

A small, self-hosted CRUD API for storing links to arbitrary media — books, articles, movies, TV shows, YouTube videos, podcasts, and anything else with a URL. One Go binary, no JS build step, SQLite by default, optional Postgres, designed to run in a container.

## Features

- Create, read, update and delete media items with tags, status, rating and free-form JSON metadata
- Filtering by query text, media type, tag, status and rating, with cursor pagination
- An inbox page (`/inbox`): a queue of items tagged `inbox`, oldest first, with inline tag editing that advances card by card and a review panel that can revert the changes
- Each inbox card has an "Ignore" button, so an item you do not care about can be dropped in one click — behind a confirmation, since it deletes the item outright
- The inbox paginates like the main list, so a long queue loads more items as you scroll
- A queue page (`/queue`): an ordered watch queue worked through one item at a time, with the current item embedded, a reorderable "Up next" list and a restorable consumed history
- Item cards mark the items that are already in the queue, so the queue state is visible without opening the queue page
- Tag suggestions in the create and edit modals, derived from the tags of similar items — weighted by channel/site name (e.g. the YouTube channel), then URL host, media type, shared tags and wording
- On-demand metadata enrichment via OpenGraph/Twitter cards and YouTube oEmbed (no API key required)
- Optional fetch-on-create
- Statistics endpoint with counts by type/status/tag, average rating and recent additions
- Optional webhook notification (e.g. a Home Assistant automation) when the inbox reaches a configurable number of untriaged items
- Optional RSS/Atom feed subscriptions (`/feeds`): new entries appear as items tagged `inbox` plus the feed's own tags, with an optional per-feed media type, conditional GET and global URL dedupe
- Cross-tab sync: open tabs poll a change token and refresh themselves when another tab writes, animating the difference instead of redrawing the whole list
- API tokens with hashed storage and a CLI for create/list/revoke
- API tokens, native OIDC/passkey sign-in (Pocket ID) and trusted reverse-proxy header auth; Cloudflare Tunnel ready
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

All `/api/v1/*` routes require either `Authorization: Bearer <token>` or a valid OIDC session cookie (`ml_session` by default). Health endpoints (`/healthz`, `/readyz`, `/version`) do not.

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
| `GET` | `/api/v1/feeds` | List feed subscriptions |
| `POST` | `/api/v1/feeds` | Subscribe to a feed (optional `media_type`) |
| `PATCH` | `/api/v1/feeds/{id}` | Edit a feed's tags, interval or media type |
| `DELETE` | `/api/v1/feeds/{id}` | Unsubscribe |
| `POST` | `/api/v1/feeds/{id}/refresh` | Poll one feed now |
| `GET` | `/api/v1/queue` | List the active queue (add `?include_consumed=true` for the history) |
| `POST` | `/api/v1/queue` | Add an item to the queue (`{"item_id":"..."}`) |
| `POST` | `/api/v1/queue/next` | Consume and return the head of the queue |
| `PATCH` | `/api/v1/queue/{id}` | Move an entry to a zero-based position |
| `DELETE` | `/api/v1/queue/{id}` | Remove an entry |
| `POST` | `/api/v1/queue/{id}/restore` | Put a consumed entry back at the end |
| `GET` | `/api/v1/stats` | Statistics (authenticated unless `MEDIALINK_STATS_PUBLIC=true`); accepts the same filters as `/api/v1/items` |
| `GET` | `/api/v1/me` | Current principal (token, OIDC session or trusted proxy) |
| `GET` | `/api/v1/changes` | Change token for cross-tab sync (see below) |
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

Every item carries a `queued` boolean that says whether it currently sits in the
active watch queue (`false` for an item that was never queued, or whose entry
has already been consumed). The web UI shows it as a badge on the card, so an
already-queued item is recognisable before you try to queue it again.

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

The endpoint accepts the same filters as `GET /api/v1/items` — `q`, `status`, `tag`, `type`, `min_rating` and `max_rating` — and every count is then computed over the items that match them, rather than over the whole library. The web UI uses this to show the media-type bar's counts for the filters that are currently selected.

```bash
curl -H "Authorization: Bearer ml_..." \
  "http://localhost:8080/api/v1/stats?status=done&type=book"
```

A `by_type` bucket only lists the media types that are present in the filtered set, so a type excluded by the filters is absent from the array rather than listed with a count of zero. With no filters at all the response covers every item, which is what the statistics page shows.

Errors use `application/problem+json` with `type`, `title`, `status` and `detail` fields.

### Cross-tab sync

```bash
curl -H "Authorization: Bearer ml_..." http://localhost:8080/api/v1/changes
```

```json
{"token": "i:42:2026-11-28T21:04:11.512331Z|t:8:2026-11-26T09:15:02.0912Z|q:3:2026-11-29T08:12:44.1201Z"}
```

The token is an opaque digest of "did anything change": the row count and the newest
`updated_at` of `media_items`, of `tags` and of `queue_entries`. It moves on every item
create, update and delete, on every tag create, **rename** and delete, and on every
queue add, consume, restore, reorder and delete. Renames need `tags.updated_at`
(added in migration `0003`), and the counts are what make deletes visible: removing a
row that is not the newest leaves `MAX(updated_at)` exactly where it was.

The web UI polls this endpoint every 3 seconds while a session is active, and reloads
whatever the current page shows (list, open item, tags, stats, feeds, inbox or queue)
when the token moves — so an edit made in one tab appears in the others without a
manual reload. There is no push channel: no SSE, no WebSocket. The token is deliberately
global (per-user attribution is out of scope), which is the right behavior for a
self-hosted library where every open tab belongs to someone who wants to see the change.

A change that arrives from another tab is diffed against the list on screen rather than
redrawn. Cards that appeared fade and slide in, cards that changed pulse once, cards
that were deleted fade out, and cards that did not change keep their DOM node — so
they do not flicker, lose their hover state or restart their thumbnail fade. Changes
made in the tab you are working in are not animated: they already have their own
feedback in the form and a toast, and a second animation on top of that is noise.
The animation respects `prefers-reduced-motion`.

Every successful mutation also returns the token of the state it wrote, in an
`X-Change-Token` response header:

```
HTTP/1.1 201 Created
X-Change-Token: i:43:2026-11-28T21:09:55.091203Z|t:8:2026-11-26T09:15:02.0912Z|q:3:2026-11-29T08:12:44.1201Z
```

The value travels in a header rather than in the JSON body so the existing item and tag
payloads stay unchanged and so `204 No Content` deletes can carry it too. It is stamped by
`POST/PUT/PATCH/DELETE /api/v1/items…`, `POST/PATCH/DELETE /api/v1/tags…`,
`POST/PATCH/DELETE /api/v1/queue…`, `POST /api/v1/queue/next` and
`POST /api/v1/queue/{id}/restore`, and `POST /api/v1/metadata/fetch` when `item_id` is
present. The client uses it to move its
polling baseline to exactly the state it just rendered, which is what stops a tab from
reloading a second time for its own write; a tab that gets no stamp falls back to ignoring
the next difference it observes. Failed writes (400/404) carry no token, since nothing
changed.

## Token management

Tokens are random `ml_...` strings. Only their SHA-256 hash and an 8-character display prefix are stored.

```bash
medialink token create --name laptop --subject me@example.com
medialink token list
medialink token revoke ml_a1b2c3   # prefix or full ID
```

For containers: `docker compose exec medialink medialink token create --name ...`.

## Re-enriching existing metadata

The tag-suggestion scorer uses `metadata["site_name"]` — for YouTube the channel
name from oEmbed (`"<Channel> on YouTube"`) — as its strongest similarity
signal. Enrichment on create is off by default
(`MEDIALINK_METADATA_FETCH_ON_CREATE=false`), so items saved before it was
enabled have no channel. This command walks the library, re-fetches the missing
metadata and saves it:

```bash
medialink re-enrich                 # only items without a site name
medialink re-enrich --force         # re-fetch every item
medialink re-enrich --limit 50      # cautious first run
medialink re-enrich --dry-run       # fetch but write nothing
medialink re-enrich --overwrite     # replace existing title/description/thumbnail too
```

Without `--overwrite`, only empty title, description and thumbnail fields are
filled, so a hand-edited title is kept. A non-empty fetched `site_name` and
`embed_url` are always stored, and an item still typed `other` adopts the
suggested media type — exactly the create and metadata-fetch behaviour. Items
with no URL, and items that already carry a site name (unless `--force`), are
skipped, which keeps a second run cheap.

The summary reports items scanned, fetched, updated, the number whose media type
changed, skips, and failures broken down by reason (`blocked/private address`
for localhost/LAN links, `no metadata`, `timeout`, `upstream error`, ...). A
bad URL never aborts the run. Requests are paced between fetches, so a large
library takes a while but does not hammer the upstream host. Metadata fetching
must be enabled (`MEDIALINK_METADATA_FETCH_ENABLED=true`, the default); the
command needs no other configuration.

## Configuration

Every variable is prefixed `MEDIALINK_`.

### General

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `8080` | Bind port |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `LOG_FORMAT` | `text` | `text` or `json` |
| `AUTH_STRATEGIES` | `token` | Comma-separated: `token`, `oidc`, `proxy` |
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

### OIDC / passkey sign-in (Pocket ID)

Enable the `oidc` strategy for native sign-in with a passkey. Media Link is a
confidential OIDC client: it uses the authorization-code flow with PKCE (S256),
verifies the ID token (signature, issuer, audience, expiry and nonce) and keeps
a revocable, DB-backed session in a `HttpOnly` cookie. API tokens continue to
work alongside it.

| Variable | Default | Description |
|---|---|---|
| `OIDC_ISSUER` | `https://auth.oonraid.com` | Provider issuer (discovery URL is derived from it) |
| `OIDC_CLIENT_ID` | — | Required when `oidc` is enabled |
| `OIDC_CLIENT_SECRET` | — | Required when `oidc` is enabled |
| `OIDC_REDIRECT_URL` | `https://media.oonraid.com/auth/oidc/callback` | Registered callback URL |
| `OIDC_SCOPES` | `openid,profile,email` | Requested scopes |
| `SESSION_COOKIE_NAME` | `ml_session` | Session cookie name |
| `SESSION_DURATION` | `24h` | Session lifetime (also the cookie's Max-Age) |
| `SESSION_SECURE` | `true` | Set the `Secure` flag on cookies |
| `SESSION_SAMESITE` | `lax` | `lax`, `strict` or `none` |

Register `https://media.oonraid.com/auth/oidc/callback` as the callback URL in
Pocket ID (confidential client). Scopes are comma-separated
(`openid,profile,email`). The UI shows a "Sign in with Pocket ID" button;
`/api/v1/me` reports `source: "oidc"`. State-changing requests that carry the
session cookie are checked against the browser's `Origin`/`Referer`, which
supplements SameSite cookies as CSRF protection. Sign-out deletes the local
session and redirects to the provider's end-session endpoint. For the complete
setup — tunnel routes, Pocket ID client registration, local development and
recovery — see `docs/auth.md`.

### Notifications

When enabled, a background check counts the items tagged `inbox` (the untriaged
queue behind `/inbox`) every `CHECK_INTERVAL` and POSTs a JSON webhook once the
count reaches `THRESHOLD`. It fires on the refill: it stays quiet while the
count remains high, and fires again once the inbox has been refilled — either
by draining it below the threshold or by adding untriaged items after the last
notification. `COOLDOWN` is a second guard that prevents a repeat even if the
inbox is refilled again quickly.

| Variable | Default | Description |
|---|---|---|
| `NOTIFY_ENABLED` | `false` | Master switch; requires `NOTIFY_WEBHOOK_URL` |
| `NOTIFY_THRESHOLD` | `20` | Untriaged items needed to fire |
| `NOTIFY_WEBHOOK_URL` | — | Required when enabled; treated as trusted config (no SSRF filtering) |
| `NOTIFY_COOLDOWN` | `1h` | Minimum time between notifications |
| `NOTIFY_CHECK_INTERVAL` | `5m` | How often the inbox count is checked |
| `NOTIFY_TIMEOUT` | `10s` | Per-request timeout for the webhook POST |
| `NOTIFY_TAG` | `inbox` | Tag marking the untriaged items |

The request is `POST` with `Content-Type: application/json` and a body of
`{"count": 12}` — the count only, no other fields. The tag name is configurable
with `MEDIALINK_NOTIFY_TAG` (default `inbox`). A failed delivery is retried on
the next check, and the cooldown delays a notification rather than discarding
it: a crossing inside the cooldown window is delivered once the window passes.

#### Home Assistant

Create an automation with a **Webhook** trigger and use its webhook ID in the
URL, e.g. `http://homeassistant.local:8123/api/webhook/medialink-inbox`
(`http://homeassistant:8123/api/webhook/<id>` from inside the Media Link
container). The trigger accepts only `POST` and `PUT`, and the webhook ID is the
only credential — treat it as a secret. The posted body is available to
templates as `trigger.json`:

```yaml
automation:
  - alias: Media Link inbox threshold
    triggers:
      - trigger: webhook
        webhook_id: medialink-inbox
        allowed_methods:
          - POST
    actions:
      - action: notify.notify
        data:
          message: "Media Link inbox has {{ trigger.json.count }} untriaged items"
```

The full guide is in `docs/notifications.md`.

### Feeds

When enabled, Media Link subscribes to RSS 2.0 and Atom feeds and turns a new
entry into an item, so a source can be followed instead of copy-pasted. Feeds
are managed on the `/feeds` page (and through `/api/v1/feeds`): add or remove a
subscription, edit its tags, set a per-feed poll interval or media type, and
trigger an immediate refresh.

A new entry becomes an item with the `inbox` tag plus the feed's own tags, so it
lands in the `/inbox` queue. The item's title, summary, thumbnail and published
date come from the feed itself; there is no per-entry page fetch. The media type
is the feed's assigned type when set; otherwise it is inferred: `youtube_video`
for a YouTube link, `podcast` for an audio enclosure, otherwise `article`. An
assigned type affects only entries created after it is set — existing items are
not backfilled.

Two rules keep a poll from filling the library with things you already have:

- **New entries only.** On the first successful fetch, every entry the feed
  already offers is recorded as seen and nothing is created. A subscription
  starts from the moment you subscribe, not from the feed's archive.
- **Global URL dedupe.** An entry whose URL is already in the library is
  skipped, even when it came from a different feed, and recorded as seen so the
  check does not run again.

Fetches use a conditional GET (`If-None-Match` / `If-Modified-Since`), so an
unchanged feed costs a `304` and no body. A failed fetch is retried on the next
tick and its message is shown on the feed's row as its last error. Feeds are
disabled by default; set `MEDIALINK_FEED_ENABLED=true` to start the poller.

| Variable | Default | Description |
|---|---|---|
| `FEED_ENABLED` | `false` | Master switch; enables the background poller |
| `FEED_INTERVAL` | `30m` | Global poll interval; a feed's `interval_seconds` overrides it |
| `FEED_FETCH_TIMEOUT` | `15s` | Per-fetch timeout |
| `FEED_MAX_BODY_BYTES` | `4194304` | Max feed document size (4 MiB) |
| `FEED_MAX_ENTRIES` | `50` | Most entries processed from one feed document (newest first) |
| `FEED_INBOX_TAG` | `inbox` | Tag applied to every new feed item |

Feed URLs pass the same public-address SSRF guards as the metadata fetcher —
private IPs and DNS rebinding are rejected — but any port is allowed, because
feeds are often served from a high port. The full guide is in `docs/feeds.md`.

### Queue

The watch queue (`/queue`) is an ordered list of items worked through one at a
time. Consuming an entry moves it to the consumed history and, by default, sets
the item's status to `done`. Set `MEDIALINK_QUEUE_MARK_DONE=false` to leave the
item's status alone when its entry is consumed.

The item list marks the items that are currently in the queue, so an
already-queued item is recognisable on the main page. Only an active entry
counts: once an entry has been consumed the item loses its mark again.

| Variable | Default | Description |
|---|---|---|
| `QUEUE_MARK_DONE` | `true` | Set an item's status to `done` when its queue entry is consumed; set to `false` to leave the status alone |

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

## Logging and audit trail

Media Link logs one structured line per request (and per authentication
event) so that traffic can be audited and investigated after the fact. Set
`MEDIALINK_LOG_FORMAT=json` to emit machine-readable records for a log
collector; the default `text` format uses `key=value` pairs.

### Per-request fields

Every request line carries the following:

| Field | Meaning |
|---|---|
| `method`, `path`, `status`, `duration_ms` | The request and its outcome |
| `request_id` | Correlation id for the request (see below) |
| `peer_ip` | Address of the machine that opened the connection |
| `client_ip` | The address the request is attributed to |
| `xff_trusted` | Whether the forwarded header was believed |
| `xff` | Raw `X-Forwarded-For` chain (when present) |
| `user_agent` | `User-Agent` header (when present) |
| `referer`, `origin` | `Referer` / `Origin` headers (when present) |

`/healthz` and `/readyz` are not logged, and successful polls of
`/api/v1/changes` are logged at `debug` so they do not bury the log.

A rejected request (401 or 403) is logged at `warn` and a server error at
`error`; everything else is logged at `info`.

### Request IDs

Every request gets a correlation id. If the client sends an `X-Request-Id`
header it is reused verbatim, otherwise one is generated and returned in the
`X-Request-Id` response header. Put the id in your own log lines to join
them to the request record.

### Which IP is logged

`X-Forwarded-For` is set by the client and can be forged, so it is only
trusted when the connection itself comes from a proxy you control:

- **`peer_ip`** is the socket address of the connection. It cannot be forged
  by the client, but behind a reverse proxy it is the proxy's address.
- **`xff`** is the raw `X-Forwarded-For` header, recorded verbatim. A
  spoofed value is therefore visible in the log rather than silently
  believed.
- **`client_ip`** is the address the request is attributed to: the first
  entry of the forwarded chain when the peer is a trusted proxy, and the peer
  address otherwise.
- **`xff_trusted`** says which of the two applied — `true` when the peer is
  in `MEDIALINK_TRUSTED_PROXIES`, `false` otherwise.

Set `MEDIALINK_TRUSTED_PROXIES` to the CIDR of your reverse proxy (for
example `172.16.0.0/12` for Docker, or the Cloudflare tunnel subnet) so that
`client_ip` reflects the real caller. When the list is empty, forwarded
headers are recorded but never believed.

### Authentication events

Sign-in activity is logged separately as an `auth` event with `event`
(`oidc_login`, `oidc_callback`, `oidc_logout`), `outcome` and the same
network fields as the request log. Rejected authentication attempts are
logged at `warn` with `event=auth_failure` and a `reason`
(`missing_credentials`, `invalid_credentials`), so repeated failures from one
address — the signature of credential probing — are easy to spot.

## Cloudflare Tunnel and Pocket ID

Auth is a middleware chain over an `auth.Principal`, so handlers never depend on
the credential mechanism. The recommended deployment exposes Media Link and
Pocket ID through **one remote-managed Cloudflare Tunnel** on the same Docker
network:

| Public hostname | Origin service |
|---|---|
| `media.oonraid.com` | `http://medialink:8080` |
| `auth.oonraid.com` | `http://pocketid:1411` |

Cloudflare terminates TLS at the edge, so the origins stay plain HTTP. Both
hostnames are single-level and covered by Universal SSL. Create the tunnel in
the Cloudflare dashboard, add the two published-application routes above, and
confirm the auto-created CNAMEs resolve to a `...cfargotunnel.com` target. Keep
the tunnel token in `.env`, never in the image.

### Pocket ID setup

1. Start the `pocketid` service with `APP_URL=https://auth.oonraid.com`, a
   generated `POCKETID_ENCRYPTION_KEY`, `ALLOW_USER_SIGNUPS=disabled` and
   `TRUSTED_PLATFORM=CF-Connecting-IP`.
2. Open `https://auth.oonraid.com/setup`, create the admin account and enroll
   **two** passkeys — your daily device and a backup (synced password-manager
   passkey or security key).
3. Keep `WEBAUTHN_ALLOW_SYNCED_PASSKEYS=true` and
   `WEBAUTHN_USER_VERIFICATION=required`.
4. In Administration → OIDC Clients add a **confidential** client named
   `Media Link` with callback `https://media.oonraid.com/auth/oidc/callback`,
   scopes `openid profile email` and access limited to your own group. Copy its
   client ID and secret into `.env`.

### Deployment variables

Secrets live in `.env` (gitignored); `.env.example` is a blank template.

| Variable | Used by | Description |
|---|---|---|
| `MEDIALINK_OIDC_ISSUER` | Media Link | `https://auth.oonraid.com` (default) |
| `MEDIALINK_OIDC_CLIENT_ID`, `MEDIALINK_OIDC_CLIENT_SECRET` | Media Link | Confidential client credentials from Pocket ID (required with `oidc`) |
| `MEDIALINK_OIDC_REDIRECT_URL` | Media Link | Must exactly match the registered callback (default `https://media.oonraid.com/auth/oidc/callback`) |
| `MEDIALINK_OIDC_SCOPES` | Media Link | Comma-separated scopes, e.g. `openid,profile,email` |
| `MEDIALINK_SESSION_COOKIE_NAME`, `MEDIALINK_SESSION_DURATION` | Media Link | Cookie name (`ml_session`) and lifetime (`24h`) |
| `MEDIALINK_SESSION_SECURE`, `MEDIALINK_SESSION_SAMESITE` | Media Link | `true` and `lax` in production |
| `MEDIALINK_TRUSTED_PROXIES` | Media Link | CIDR allowlist, mandatory if `proxy` is enabled (e.g. `172.16.0.0/12`) |
| `POCKETID_ENCRYPTION_KEY` | Pocket ID | `openssl rand -base64 32`; keep it safe or backups are unrecoverable |
| `CLOUDFLARE_TUNNEL_TOKEN` | cloudflared | Remote-managed tunnel token |

The full Media Link variable reference is in the Configuration section above;
every container variable is prefixed `MEDIALINK_`.

### Deploy to Aiven Runtime

`deploy/compose.aiven.yaml` deploys Media Link to
[Aiven Runtime](https://aiven.io/docs/products/runtime) next to an
Aiven-managed PostgreSQL service. Aiven does not deploy an application from an
`image:` property, so every application service there uses `build:` with a
Dockerfile from the repository — `deploy/medialink/Dockerfile` for the app
itself, and `deploy/pocketid/Dockerfile` and `deploy/cloudflared/Dockerfile`
wrap the upstream images in a `FROM` instruction for that reason. No
Dockerfile sits at the repository root because Aiven would detect it as a
standalone single-application manifest and pick it over the compose file.

The full walkthrough, including the environment variables to set after the
first scan, is in [`docs/aiven.md`](docs/aiven.md).

### Compose additions

`compose.yaml` already contains these services; the abbreviated snippet shows
the OIDC wiring so it can be adapted to another deployment:

```yaml
services:
  medialink:
    environment:
      MEDIALINK_AUTH_STRATEGIES: token,oidc,proxy
      MEDIALINK_TRUSTED_PROXIES: 172.16.0.0/12
      MEDIALINK_OIDC_ISSUER: https://auth.oonraid.com
      MEDIALINK_OIDC_CLIENT_ID: ${MEDIALINK_OIDC_CLIENT_ID}
      MEDIALINK_OIDC_CLIENT_SECRET: ${MEDIALINK_OIDC_CLIENT_SECRET}
      MEDIALINK_OIDC_REDIRECT_URL: https://media.oonraid.com/auth/oidc/callback
      MEDIALINK_OIDC_SCOPES: openid,profile,email
      MEDIALINK_SESSION_COOKIE_NAME: ml_session
      MEDIALINK_SESSION_DURATION: 24h
      MEDIALINK_SESSION_SECURE: "true"
      MEDIALINK_SESSION_SAMESITE: lax
    volumes:
      - medialink-data:/data

  pocketid:
    image: ghcr.io/pocket-id/pocket-id:v2
    environment:
      APP_URL: https://auth.oonraid.com
      ENCRYPTION_KEY: ${POCKETID_ENCRYPTION_KEY}
      TRUSTED_PLATFORM: CF-Connecting-IP
      TRUST_PROXY: "172.16.0.0/12"
      ALLOW_USER_SIGNUPS: disabled
      ALLOW_INSECURE_CALLBACK_URLS: "false"
    volumes:
      - pocketid-data:/app/data

  cloudflared:
    image: cloudflare/cloudflared:latest
    command: tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN}
    depends_on: [medialink, pocketid]

volumes:
  medialink-data:
  pocketid-data:
```

The scopes value is comma-separated because Media Link parses lists that way;
keep it in sync with the scopes configured on the Pocket ID client.

### Sign-in flow

1. The UI's "Sign in with Pocket ID" button (or `GET
   /auth/oidc/login?redirect=/some/path`) creates state, nonce and a PKCE
   verifier, then redirects to Pocket ID's `/authorize` endpoint.
2. After the passkey prompt, Pocket ID redirects to
   `/auth/oidc/callback?code=...&state=...`. Media Link consumes the state once,
   exchanges the code server-to-server using the client secret and
   `code_verifier`, and verifies the ID token's signature, issuer, audience,
   expiry and nonce before trusting any identity.
3. A revocable, DB-backed session is created and its ID is set in an
   `HttpOnly` cookie. `/api/v1/me` then reports `source: "oidc"`, and API calls
   use that cookie — no `ml_` token needed. API tokens remain valid alongside
   it for `curl` and CLI clients.
4. `POST /auth/oidc/logout` deletes the local session, clears the cookie and
   redirects to Pocket ID's end-session endpoint.

Trusted-proxy header auth remains available for forward-auth setups: set
`MEDIALINK_AUTH_STRATEGIES=token,proxy`, send `Remote-User: user@example.com`
from the proxy and lock `MEDIALINK_TRUSTED_PROXIES` to the proxy's CIDR —
without that allowlist the headers could be spoofed.

### Local development without the tunnel

Pocket ID can run at `http://localhost:1411` with passkeys (localhost is a
secure context). Point Media Link's issuer at it and register a separate
confidential client with callback `http://localhost:8080/auth/oidc/callback`.
WebAuthn RP IDs differ between `localhost` and `auth.oonraid.com`, so a passkey
enrolled locally will not work in production — enroll a production passkey
after cutover. See `docs/auth.md` for the full local test flow.

### Verification

These checks confirm the documentation matches the implementation (steps 1–8
were verified separately):

- `grep -n 'OIDC_ISSUER\|OIDC_CLIENT\|OIDC_REDIRECT\|OIDC_SCOPES\|SESSION_' internal/config/config.go`
  — every documented variable is read by `config.Load`.
- `grep -n 'auth/oidc' internal/api/server.go` — `/auth/oidc/login`,
  `/auth/oidc/callback` and `POST /auth/oidc/logout` are mounted.
- `docker compose config` — the three services and two named volumes resolve;
  no secret is baked into `compose.yaml`.
- `docker compose -f deploy/compose.aiven.yaml config` — the four services and
  three named volumes resolve; no secret is baked into the Aiven manifest.
- `go test ./... && go vet ./... && go build ./...` — documentation changes
  must not break the build or tests.
- At runtime: `curl https://media.oonraid.com/healthz` returns `{"status":"ok"}`
  without credentials, `/api/v1/me` returns `"source":"oidc"` for a signed-in
  browser, and a Bearer `ml_` token still works via `curl`.

## Backups & Recovery

### Volumes to back up
- `medialink-data`: SQLite database (including WAL/SHM files)
- `pocketid-data`: Pocket ID database and uploads

### Backup Procedures
- **SQLite**: Stop the container, then copy `/data/medialink.db` from the volume. Alternatively, use `sqlite3 .backup` from inside the container. The WAL/SHM files are recreated from the main DB.
- **Pocket ID**: Use the built-in data export/import feature for portable backups.
- **Postgres**: Use `pg_dump` against the configured database.

### Security & Recovery
- **Encryption Key**: Store `POCKETID_ENCRYPTION_KEY` in a password manager; without it, backups are unrecoverable.
- **Lost Passkey**:
  - Use a Pocket ID admin (on another device) to reset the user's passkeys.
  - Use the `STATIC_API_KEY` to call the admin API (if configured).
  - As a last resort, recreate the container with a fresh database (this loses identities but preserves Media Link data).

### Verification
- **Restore Test**: Perform a test restore once on a spare machine before relying on these procedures for production recovery.

## Development

```bash
make test     # go test ./...
make vet      # go vet ./...
make fmt      # gofmt
make tidy     # go mod tidy
make build    # binary at bin/medialink
```

Tests use a temporary SQLite database and cover CRUD, validation, filters/pagination, tags, stats, auth, metadata parsing and the cross-tab change token. Postgres integration tests are planned behind an `//go:build integration` tag.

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
`./cmd`, `./internal`, `./migrations`, `go.mod`, `go.sum`, and
`./deploy/medialink/Dockerfile` and rebuilds on any change. Changes trigger a
rebuild rather than a file sync because templates and static assets are
embedded into the binary with `go:embed`, so a running container can't pick
them up without recompiling. The SQLite database lives in the `medialink-data`
named volume and therefore persists across
rebuilds. The dev override also sets `MEDIALINK_LOG_LEVEL=debug`. Stop with
Ctrl-C, then `make docker-dev-down` (use `docker compose -f compose.yaml -f
compose.dev.yaml down -v` to also delete the dev database).

## Layout

```
cmd/medialink/            CLI entrypoint
internal/api/             Router, handlers, request DTOs
internal/auth/            Principal, tokens, middleware
internal/clientip/        Request IP resolution (peer, forwarded chain, trusted proxies)
internal/config/          Env parsing and DSN assembly
internal/feed/            RSS/Atom parser, conditional-GET fetcher and poll loop
internal/metadata/        Fetcher, OpenGraph parser, YouTube oEmbed, SSRF checks
internal/netguard/        Shared SSRF guard used by the metadata and feed fetchers
internal/model/           Domain types
internal/oidc/            OIDC client: discovery, PKCE, ID token verification
internal/reenrich/        Bulk metadata backfill (`medialink re-enrich`)
internal/store/           Store interface, migrations, dialects, SQL implementation
migrations/{sqlite,postgres}/  Embedded schema migrations
deploy/                   Aiven Runtime manifest and all Dockerfiles (app + wrappers)
docs/aiven.md             Aiven Runtime deployment guide
docs/auth.md              Full passkey/OIDC deployment and verification guide
docs/feeds.md             Feed subscriptions: pipeline, config and API
docs/ideas/               Feature ideas, one file per idea, by time window
```

See `PLAN.md` for the original implementation plan and design decisions, and
`docs/ideas/README.md` for the feature ideas backlog.
