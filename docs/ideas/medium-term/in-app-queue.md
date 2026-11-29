# In-app watch queue

**Window:** Medium term

## Goal

A queue you can work through one item at a time — click "next" and the next
video/article/book opens. The original ask is specifically for YouTube, but the
idea generalises to any item with a URL.

## Shape

The queue is **not** a filter over items; it is an *ordered list*, which the
current `media_items` schema cannot express. Two options:

- **A `queue_position` column on `media_items`** — simplest, and an item can be
  in the queue at most once. Loses the queue if the item is deleted.
- **A separate `queue_entries` table** (`item_id`, `position`, `added_at`) —
  survives item deletion, supports the same item appearing twice, and keeps the
  library schema clean. More work, more correct.

Recommendation: the separate table. The queue is a distinct concept from the
item, and the app already uses join tables (`media_tags`).

API surface:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/queue` | Add an item to the queue |
| `GET` | `/api/v1/queue` | List the queue in order |
| `POST` | `/api/v1/queue/next` | Pop and return the next entry |
| `PATCH` | `/api/v1/queue/{id}` | Reorder |
| `DELETE` | `/api/v1/queue/{id}` | Remove from the queue |

The UI is a single card showing the next entry, with the media embedded. For
YouTube the embed URL is already produced by the oEmbed fetcher
(`model.Metadata.EmbedURL` → `https://www.youtube.com/embed/<id>`), so no
extra YouTube API work is needed.

## Open questions

- Should "next" mark the item `done` automatically, or leave the status alone?
- Should the queue have per-item expiry (e.g. a watch-later that clears after
  30 days)?
- Does popping an entry remove it, or mark it consumed so it can be un-popped?

## Depends on

The random-item idea gives a cheap way to refill an empty queue.
