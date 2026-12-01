# RSS feed scraping

**Window:** Medium term

**Status:** Implemented — global poll interval with a per-feed override, RSS 2.0
and Atom, a Feeds page. See [What was built](#what-was-built) at the end.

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

## What was built

The three open questions were answered as the decisions at the top of this
effort:

- **Poll interval** is global — `MEDIALINK_FEED_INTERVAL`, default `30m` — with
  an optional per-feed `interval_seconds` override. `0` means "follow the
  global interval"; any other positive value is that feed's own. A feed is due
  when its `last_fetched_at` is older than its interval, so a feed that is not
  due is skipped without a request.
- **Feed errors** are retried silently on the next tick and surfaced in the
  Feeds page as the feed's `last_error` (with `last_fetched_at` next to it). A
  failed fetch is recorded with the error message and the OLD validators kept,
  so the next conditional GET still matches and an unchanged feed is not
  downloaded again just because one poll failed. One failing feed never stops
  the loop; the other feeds are still polled.
- **Media type** is inferred from the entry: `youtube_video` for a YouTube
  watch/shorts/embed or `youtu.be` link, `podcast` when the entry carries an
  audio enclosure, otherwise `article`. A channel or playlist URL stays an
  article, since it is not a single video.

The shape grew three columns over the original sketch, all needed by the
decisions above: `feeds.tags` (a JSON array, the same shape `api_tokens.scopes`
uses), `feeds.interval_seconds` for the per-feed override, and
`feeds.entry_count` for the count the Feeds page shows. `feed_items` also stores
the entry `url`, because the global URL dedupe needs it without a second lookup
into `media_items`. Both tables are created by migration `0004_feeds` in both
dialects, identical SQL.

### New entries only

A subscription starts from the moment of subscribing. On the FIRST successful
fetch of a feed (when `last_fetched_at` is empty) every entry the feed already
offers is recorded as seen and none of it becomes an item. The feed's
`last_fetched_at` is then set, so the next poll only sees entries published
after the subscription. This is why subscribing to a feed with years of archive
does not dump the archive into the library.

### Global URL dedupe

An entry whose URL is already in the library is skipped, even when it came from
a different feed — the same link in two feeds should not become two items. It
is recorded as seen at the same time, so the check does not run again on every
poll for the rest of the feed's life. Within a single feed the feed's own GUID
is the first dedupe key; the URL check is the second, global one.

### SSRF guards moved to `internal/netguard`

The metadata fetcher's SSRF helpers were unexported, so a feed package could
not reuse them. They moved to `internal/netguard` and the port policy became a
parameter: the metadata path keeps `StandardPorts` (80/443 only, its existing
behaviour), while feeds pass `AllowAnyPort` because feeds are commonly served
from a high port. Every other protection is unchanged — DNS is resolved once and
rejected if any address is non-public, the dialer re-checks the address at
connect time to close the DNS-rebinding window, and every redirect hop is
re-validated (at most 3). `internal/metadata` keeps its exported sentinel names
as aliases of the `netguard` values.

### Tags

A feed carries its own tags, and a new entry gets those plus the inbox tag
(`MEDIALINK_FEED_INBOX_TAG`, default `inbox`), so it lands in the inbox queue.
The feed's title is deliberately NOT auto-applied as a tag: a title is prose,
not part of the user's tagging vocabulary, and appending it would flood the tag
picker with one-off names.

### Metadata

Everything on the item comes from the feed itself. There is no per-entry page
fetch: the feed already says what the entry is, and fetching every linked page
would turn one poll into hundreds of requests. Title falls back to the URL when
the entry has none — an item without a name is worse than a URL for a title.
Summary, thumbnail image (only when it is an absolute http(s) URL) and the
published date all come from the entry.

### Deliberately out of scope

- **No per-feed authentication headers.** Private feeds need credentials, and
  the private-feed idea is the separate place for that. This keeps the feed
  URL a plain public address the SSRF guard can validate.
- **YouTube monitoring is not built.** It needs feed-shaped access to channels
  and playlists, and the RSS machinery it needs (conditional GET, dedupe,
  per-entry items) now exists. It is a separate idea on top of this one.

### Deviations from the spec

- The body cap, title and summary limits are enforced as before, but title and
  summary truncation counts **characters** rather than bytes, so a multi-byte
  title is cut at the same visible length as an ASCII one. The stored item still
  respects the API's limits.
- The original notes suggested the poller needed its own rate-limit budget
  because the metadata limiter is per-principal. The poller instead polls one
  feed at a time and relies on the per-feed interval, which is the budget that
  matters for a background job; there is no extra token-bucket on top.
- Atom `<content>` is used when `<summary>` is missing, as the spec allows; the
  image is taken from `rel="enclosure"` links with an `image/*` type, and a
  relative image URL is dropped (there is no base that is guaranteed to be the
  publisher's).


### Changed after: a feed can assign its media type

The original inference decision above still holds per entry, but a feed may now
pin one type (`youtube_video`, `article`, `podcast`, `audio`, `website`,
`other`) for everything it creates. The link-free categories (`book`, `movie`,
`tv_show`) are excluded: a feed entry always has a URL, so a feed could never
produce the kind of item those types describe. An explicit `media_type` on the
feed wins over the entry-based guess; an empty value keeps the inference exactly
as described above. The choice is stored on the feed by migration
`0006_feed_media_type` (`media_type TEXT NOT NULL DEFAULT ''` in both dialects),
is editable in the Feeds modal and is accepted by `POST` and `PATCH`
`/api/v1/feeds`. It applies only to entries created after the change: existing
items keep the type they were created with, and there is no backfill. Only the
feed-eligible list is accepted; the link-free types and anything else are a 400
validation problem naming `media_type`.
