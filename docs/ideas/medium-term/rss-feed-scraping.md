# RSS feed scraping

**Window:** Medium term

## Goal

Subscribe to RSS/Atom feeds and have their entries appear in the inbox
automatically, so adding and removing material from a source is a feed
subscription rather than a manual copy-paste.

## Shape

Two new tables:

- `feeds` — `id`, `url` (unique), `title`, `etag`, `last_modified`,
  `last_fetched_at`, `last_error`.
- `feed_items` — `feed_id`, `guid`, `item_id`, `fetched_at`. The GUID is the
  dedupe key, with the entry URL as a fallback.

A poller fetches each feed on an interval (or on demand from the UI), parses
RSS 2.0 and Atom, and creates `media_items` with `status = planned`, the
`inbox` tag (so the entry lands in the inbox) and the feed's own tags
auto-applied. Parsing uses `encoding/xml` (stdlib) and
`golang.org/x/net/html` (already a dependency) — no new modules.

Conditional GETs (`ETag` / `If-Modified-Since`) avoid re-downloading unchanged
feeds, which matters once there are more than a handful of feeds.

## Notes from the codebase

- The SSRF guards in `internal/metadata/ssrf.go` — `validatePublicURL` and
  `publicDialControl` — are **unexported**, so a feed package cannot reuse them
  directly. Either they get exported to a shared package (e.g.
  `internal/netguard`), or the feed fetcher needs its own copy of the
  dialer/redirect policy. Exporting them is the right call; the metadata
  package's fetch path already enforces "http(s) only, no private IPs, max 3
  redirects with re-validation, body cap".
- The metadata fetcher's rate limiting (`internal/api/handlers/ratelimit.go`)
  is per-principal and per-minute; a background poller needs its own budget,
  since a feed can point at a large site.
- The inbox membership rule is the `inbox` tag, not `status = planned` (see
  `short-term/inbox-feed.md`), so a new feed entry has to carry that tag to
  appear there; `status = planned` on its own does not.

## Open questions

- Poll interval: per-feed, or one global interval?
- What happens on a feed error — retry silently, surface it in the UI, or both?
- Should feed items be created as `media_type = article` by default, or
  inferred from the entry?
