# Notifications for automatically added items

**Window:** Medium term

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
