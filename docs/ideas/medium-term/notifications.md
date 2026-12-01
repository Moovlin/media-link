# Notifications for automatically added items

**Window:** Medium term
**Status:** Implemented — webhook channel only, for Home Assistant. See
[What was built](#what-was-built) at the end.

## Goal

Tell me when the inbox grows, without notifying me for every single addition.

## Trigger

The trigger is a threshold, not a per-item event:

- **Untriaged count exceeds N** — "the inbox has more than 20 untriaged items".
- **N new items since the last notification** — a rate-based variant that
  works even when the inbox is being drained.

Recommendation: support both, with the count-based one as the default, since
it directly matches the original ask ("perhaps when the feed reaches a certain
size").

The count of untriaged items is the same query the inbox page needs, so the
threshold check is cheap.

Under the shipped inbox, "untriaged" means carrying the `inbox` tag, not a
status: the count is a filter on that tag (`GET /api/v1/items?tag=inbox`,
counted the same way). Adding that count to the `GET /api/v1/changes`
response — as the in-app badge option below proposes — is still nearly free.

## Delivery channels

Cheapest first:

1. **In-app badge** — the UI already polls `GET /api/v1/changes` every 3
   seconds, so adding an untriaged count to that response is nearly free.
2. **Webhook** — `MEDIALINK_NOTIFY_WEBHOOK_URL` receives a JSON payload
   (`{count, newest_item_id, feed_title}`). Works with ntfy, Gotify, Home
   Assistant, or a small custom endpoint.
3. **Email** — SMTP, with the notification address configured.
4. **Push** — depends on the iOS app in the long-term list.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `MEDIALINK_NOTIFY_ENABLED` | `false` | Master switch |
| `MEDIALINK_NOTIFY_THRESHOLD` | `20` | Untriaged count that triggers a notification |
| `MEDIALINK_NOTIFY_CHANNEL` | `webhook` | `webhook`, `email`, `none` |
| `MEDIALINK_NOTIFY_WEBHOOK_URL` | — | Target for the webhook channel |
| `MEDIALINK_NOTIFY_COOLDOWN` | `1h` | Minimum gap between notifications |

The cooldown prevents a burst of feed items from producing a burst of
notifications.

## Open questions

- Does a notification fire once per threshold crossing, or repeatedly while
  the count stays above the threshold? (Recommend: once per crossing, plus the
  cooldown.)
- Should the payload include the items themselves, or just a count?
- Is the threshold per-feed or global?

## What was built

The webhook channel only, and only for the inbox: the other channels (in-app
badge, email, push) are not implemented, and the trigger is a threshold on the
inbox rather than on an RSS feed — that part of the idea waits for the feed
scraping.

**Decisions taken**

- **Webhook only.** Home Assistant is the target, so the payload is a plain
  `POST` with `Content-Type: application/json` and a body of `{"count": 12}`.
  The count and nothing else: the recipient builds its own message, and a
  leaked webhook URL cannot be used to read anything about the library. The
  full payload the original spec suggested (`newest_item_id`, `feed_title`)
  was dropped for that reason.
- **Threshold crossing, not threshold level.** A notification is sent when the
  count is at or above the threshold and the inbox has been **refilled** since
  the last notification — either because it was drained back below the
  threshold, or because untriaged items were added after the last
  notification. While the count stays high and nothing new arrives, nothing
  is sent, so a full inbox does not produce a notification on every check.
  This answers the first open question: once per crossing, plus the cooldown.
- **The refill is detected from the creation time of the newest untriaged
  item, not from the count.** The count is only a sample: a check that lands
  after the inbox was drained and refilled sees a count that never dipped
  below the threshold, so a count-only rule reads that as "still crossed" and
  stays silent — the inbox fills up again and nothing is said. The creation
  time says plainly whether the queue was filled after the last notification.
  This was found by the end-to-end check, not by the unit tests.
- **Notify when the count is at or above the threshold.** `NOTIFY_THRESHOLD=20`
  means "tell me when 20 items are waiting", not "at the 21st". The original
  spec's "more than 20" wording is not how the number reads in practice.
- **A background ticker.** The count is checked every
  `NOTIFY_CHECK_INTERVAL` (default `5m`) whether or not a browser is open.
  Checking on item creation was rejected: a burst of items would notify once
  at the end of the burst rather than at the threshold, and items added by any
  other path would not be seen at all.
- **The threshold is global.** There is one inbox, so one count and one
  threshold. A per-feed threshold is not implemented.
- **The tag is configurable.** `NOTIFY_TAG` (default `inbox`) is the tag that
  marks untriaged items, the same tag the `/inbox` page uses.

**Deviations from the original spec**

- The config names changed: `NOTIFY_CHANNEL` is gone (there is one channel),
  and `NOTIFY_CHECK_INTERVAL` and `NOTIFY_TIMEOUT` are new.
- The in-app badge option was dropped. Adding the count to the
  `GET /api/v1/changes` response is still nearly free and is a separate,
  smaller piece of work.
- The webhook URL is treated as trusted operator configuration and is **not**
  filtered by the SSRF rules the metadata fetcher applies. A Home Assistant
  instance usually sits on the local network, and the URL cannot be set
  through the API.

**Bugs this uncovered**

The cooldown initially swallowed notifications permanently. The threshold was
marked as crossed *before* the cooldown was checked, so a crossing that
happened inside the cooldown window was recorded as delivered when it was not
sent — and since nothing else considers a crossing again, the notification
was lost for good. The inbox could fill up again in silence. The threshold is
now marked as crossed only when the notification is actually delivered, so the
cooldown delays a notification rather than discarding it, and a failed
delivery is retried on the next check.

The first version detected the crossing from the count alone, which meant a
drain and a refill that happened between two checks were invisible: the count
never dipped below the threshold at a check instant, so the notifier read it
as "the threshold is still crossed" and stayed silent. The end-to-end check
caught this; the unit tests did not, because they happened to hold the
drained state across a check. The crossing is now detected from the creation
time of the newest untriaged item, which says whether the queue was refilled
after the last notification, whichever side of a check the refill fell on.

**Tests**

- `internal/notify/notify_test.go` — a threshold crossing fires once and
  stays quiet while the count stays high; draining the inbox re-arms the
  trigger; a refill that happens entirely between two checks still notifies;
  an inbox that only grew does not notify again; the payload carries the
  count and only the count; the cooldown holds a crossing back without
  swallowing it (the regression test for the bug above); a failing count and
  a failing webhook are both survivable; the real delivery path posts JSON
  with the right method and content type.
- `internal/config/config_test.go` — the defaults, the parsing, the validation
  of every option, and the rule that a disabled notification never blocks
  startup.
- `internal/store/sqlstore/store_test.go` — counting items by tag, and the
  creation time of the newest untriaged item.

**Not done**

The in-app badge, the email and push channels, a per-feed threshold, and the
notification on an RSS feed arriving (that waits for the feed scraping).
