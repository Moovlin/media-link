# Feed subscriptions: RSS and Atom

Media Link can subscribe to RSS 2.0 and Atom feeds and turn a new entry into an
item, so following a source is a subscription rather than a copy-paste. New
entries land in the inbox (they carry the `inbox` tag) and the feed's own tags
come along with them.

```
Poller (MEDIALINK_FEED_INTERVAL, or a feed's interval_seconds)
   │
   ├── list feeds, skip the ones not yet due
   │
   ├── conditional GET (If-None-Match / If-Modified-Since)
   │      ├── 304 → unchanged, nothing to do
   │      └── 200 → parse RSS 2.0 or Atom
   │
   ├── first successful fetch? → record every entry as seen, create nothing
   │
   └── otherwise, for each new entry:
          ├── GUID already seen for this feed → skip
          ├── URL already in the library       → record seen, skip
          └── else → create item (feed tags + inbox tag), mark seen
```

Feeds are disabled by default. Set `MEDIALINK_FEED_ENABLED=true` to start the
poller; without it the `/feeds` page and the API still work, but nothing is
fetched automatically (the refresh endpoint answers 503).

## 1. What a subscription does

A feed is one row with a URL, a title, its tags, an optional media type and an
optional poll interval. The poller sweeps the list on the global interval, and
each feed is polled only when it is **due** — its `last_fetched_at` is older
than its own interval, or the global one when the feed has none. A feed that is
not due is skipped without a request.

A new entry becomes an item with:

- **Title** — the entry title, or the entry URL when it has no title.
- **URL** — the entry link.
- **Media type** — the feed's assigned `media_type` when set; otherwise inferred:
  `youtube_video` for a YouTube watch/shorts/embed or `youtu.be` link,
  `podcast` when the entry carries an audio enclosure, otherwise `article`. The
  assignable types are `youtube_video`, `article`, `podcast`, `audio`, `website`
  and `other`: `book`, `movie` and `tv_show` do not need a link, and a feed entry
  always has one, so they are rejected.
- **Status** — `planned`.
- **Description** — the entry summary (HTML stripped).
- **Thumbnail** — the entry image, when it is an absolute `http(s)` URL.
- **Tags** — the feed's own tags plus the inbox tag.
- **Metadata** — `source` (the feed URL), `feed` (the feed title) and
  `published` (the entry date), when known.

The item's metadata comes from the feed itself. There is **no per-entry page
fetch**: the feed already says what the entry is, and fetching every linked page
would turn one poll into hundreds of requests.

An assigned media type affects only entries created from then on. Existing
items keep the type they were created with; changing the feed does not backfill.

## 2. Behaviour decisions

- **New entries only.** On the first successful fetch, every entry the feed
  already offers is recorded as seen and nothing is created. A subscription
  starts from the moment you subscribe, not from the feed's archive.
- **Global URL dedupe.** An entry whose URL is already in the library is
  skipped, even when it came from a different feed, and recorded as seen so the
  check does not run again on every poll.
- **Per-feed dedupe by GUID.** The feed's own identifier (`<guid>` for RSS,
  `<id>` for Atom) is the within-feed key. An entry with no usable link is
  dropped at parse time, since an item cannot be saved without a URL.
- **Errors are retried silently.** A failed fetch is recorded on the feed and
  retried on the next tick; the error shows on the feed's row as `last_error`.
  One failing feed never stops the others. The old conditional-GET validators are
  kept on failure, so the next request is still a likely `304`.
- **Conditional GET.** The stored `ETag` and `Last-Modified` are sent back as
  `If-None-Match` and `If-Modified-Since`; an unchanged feed answers `304` and
  costs no body. A response that looks like an HTML page is rejected with a
  clear error, which is the common "this URL is not a feed" case.
- **Any port, but no private addresses.** Feed URLs pass the same SSRF guards as
  the metadata fetcher — private IPs, DNS rebinding and non-public redirects are
  rejected — but any port is allowed, because feeds are often served from a high
  port. The metadata path keeps its 80/443 rule.

## 3. Configuration

All Media Link variables are prefixed `MEDIALINK_`.

| Variable | Default | Notes |
|---|---|---|
| `FEED_ENABLED` | `false` | Master switch; starts the background poller |
| `FEED_INTERVAL` | `30m` | Global poll interval |
| `FEED_FETCH_TIMEOUT` | `15s` | Per-fetch timeout |
| `FEED_MAX_BODY_BYTES` | `4194304` | Max feed document size (4 MiB) |
| `FEED_MAX_ENTRIES` | `50` | Entries processed per document (newest first) |
| `FEED_INBOX_TAG` | `inbox` | Tag applied to every new feed item |

A feed's own `interval_seconds` overrides `FEED_INTERVAL`; `0` means "use the
global interval". An interval that is set must be at least 60 seconds and at
most 30 days. The durations are plain Go duration strings (`30m`, `1h`, `90s`).
`.env.example` carries the same keys as a secret-free template.

The settings are validated only when `FEED_ENABLED=true`, so a half-configured
but disabled poller cannot stop the app from starting.

A minimal `.env`:

```bash
MEDIALINK_FEED_ENABLED=true
MEDIALINK_FEED_INTERVAL=30m
```

## 4. API

All routes need the usual authentication.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/feeds` | List subscriptions, title order |
| `POST` | `/api/v1/feeds` | Subscribe; optional `media_type`; a duplicate URL is `409` |
| `PATCH` | `/api/v1/feeds/{id}` | Edit tags, interval and/or media type |
| `DELETE` | `/api/v1/feeds/{id}` | Unsubscribe (`204`) |
| `POST` | `/api/v1/feeds/{id}/refresh` | Poll one feed now; returns `{"created": n}` |

The refresh endpoint answers `503` when the poller is not enabled. The web UI at
`/feeds` wraps these: add or remove a feed, edit its tags, set an interval and
media type, and refresh one on demand.

## 5. Security notes

- Feed URLs are operator/API input but still pass the public-address guard: a
  URL that resolves to a private address is rejected, so a feed cannot be used
  to probe the local network. Only the port rule is relaxed.
- The body cap keeps one hostile document from exhausting memory. Title and
  summary are truncated to the same limits the item API enforces, so a feed
  cannot create an item the edit form would refuse to save.
- There is no per-feed authentication header support — that is the separate
  private-feed idea. A subscription here is a public URL.

## 6. Verification checklist

- [ ] `grep -n 'FEED' internal/config/config.go` — every documented variable is
      read and validated by `config.Load`.
- [ ] `MEDIALINK_FEED_ENABLED=true` with no feeds starts, logs `feeds enabled`
      with the interval, and the process stops the poller before the store on
      shutdown.
- [ ] Subscribe to a feed with existing entries and confirm none are imported;
      publish/await a new entry and confirm exactly one item appears, tagged
      `inbox` plus the feed's tags.
- [ ] Subscribe to the same link via two feeds and confirm the second does not
      create a duplicate.
- [ ] `docker compose config` and `go build ./...` still succeed.
