# Inbox feed with fast tag editing

**Window:** Short term
**Rough size:** 3–5 days (definition (a), immediate write, one page)

## Goal

A dedicated view (a new page, e.g. `/inbox`) that lists items needing
attention, and lets the user change tags on a batch of them in one pass
without opening each item.

## What "inbox" means

Two candidate definitions, and the difference matters for everything below.

- **(a) A status.** Items whose status is `planned` are "in the inbox". This
  needs no schema change at all — `status` already exists, is already a filter
  on `GET /api/v1/items`, and the values (`planned` / `in_progress` / `done` /
  `archived`) already express a lifecycle.
- **(b) A separate `inbox` flag/table.** A boolean column or a join table
  marking items that were *captured but not yet triaged*. This models "saved
  for later, not yet looked at" more honestly than `planned` does, because
  `planned` currently doubles as "I intend to watch/read this".

**Recommendation:** ship (a) first — it is a UI feature on top of existing
filters, zero migrations, and it is trivially reversible. Add (b) only if
triaging becomes a real workflow that `planned` cannot express.

## The "swipe" editing flow

The user's mental model is a queue of items where each card can be quickly
modified and then dismissed.

1. The inbox renders a single-column stack of cards (one item per card:
   thumbnail, title, URL, current tags, media type).
2. Each card has an **inline tag editor** — the existing `tags-picker` widget
   from the edit modal, reused as-is. The card is *not* a modal; the editor is
   always visible on the card so no open/close round-trip is needed.
3. Applying a tag change issues a `PATCH /api/v1/items/{id}` with only
   `{tags: [...]}` — the patch path already ignores absent fields, so nothing
   else on the item is touched.
4. The card then advances to the next item in the queue (the "swipe"). Cards
   that were changed are marked as done and collapse out of the queue.
5. **Pending changes are reviewable.** Because every edit is written
   immediately, "pending" means "changed during this pass", not "not yet
   saved". The UI keeps the ids it touched in this session and offers a
   "Review N changes" panel listing what changed on each item (before → after),
   with a per-item revert that sends the previous tag list back in a `PATCH`.

### The alternative: a staged edit queue

There is a second reading of "then go to any pending changes" worth calling
out, because it changes the implementation:

- Staging means holding the pending state **client-side** (a JS array) and
  sending a batch write at the end. There is no server-side session to own,
  which fits the app's stateless design, but it loses cross-tab sync for the
  staged edits (the `X-Change-Token` / `GET /api/v1/changes` mechanism only
  sees committed writes) and it is lost on a page reload.
- Immediate-write-then-revert is simpler, survives a reload, and keeps the
  cross-tab poller honest, at the cost of a write per edit.

**Recommendation:** **immediate write, client-side undo list**. It is the
smaller implementation and matches how the rest of the UI already mutates
items.

## Shape

| Area | Change |
|---|---|
| API | None required for definition (a). `PATCH /api/v1/items/{id}` already supports a tags-only patch and returns the updated item. If (b) is adopted: a new `inbox` boolean on `media_items`, migration `0004_*.up.sql` in both dialects, `ItemFilter.Inbox` in `internal/model`, a filter clause in `ListItems` in `internal/store/sqlstore/store.go`, and a `dto.ParseListFilters` entry. |
| Store | Only for (b). The filter clause is one `EXISTS`/`i.inbox = ?` condition next to the existing `status`/`type` conditions. |
| UI | New page `/inbox` — a new `{{define "inbox"}}` template plus a route in `internal/web/web.go`'s `Serve` switch, a nav link in `layout.html`, and the queue + inline tag editor + review panel in `app.js`. The tag picker logic (`renderTagPicker`) is already there and should be factored out of the edit modal so both can use it. |
| CSS | Card + queue + review-panel styles in `static/css/app.css`. The existing card and chip styles should be reused rather than reinvented. |
| Tests | A Go test that `GET /inbox` returns 200 HTML with a principal, and a JS test in `tests/` that a tag change on a card sends a tags-only PATCH and advances to the next card. |

## Open questions

1. Inbox definition: status `planned`, or a dedicated flag? (Recommend `planned`
   first.)
2. What is the "queue order"? Oldest created first (a genuine backlog) or newest
   first (most recent captures)? Recommend oldest-first, so the inbox drains.
3. What advances a card? Changing a tag, or an explicit "Done" button?
   Recommend: any tag change advances it, and an explicit "Done" button is also
   available for items whose tags are already right.
4. Should the inbox be a page or a mode of the existing list? A page is simpler
   to reason about and keeps the main list untouched.
5. How long does the undo list live? Recommend: until the page is closed, capped
   at a few hundred entries.

## Notes from the codebase

- `renderTagPicker` in `internal/web/web/static/js/app.js` already renders the
  tag picker from `tag_ids`; the modal version and the card version should
  share one implementation rather than two copies.
- `PATCH /api/v1/items/{id}` sets a field only when its `Optional[T]` was
  `Set`, so a `{tags: [...]}` body leaves title, status, rating and metadata
  untouched — the tags-only patch this design needs already works.
- The card rendering in `renderCard` and the detail rendering in `renderDetail`
  are separate functions; the inbox card should reuse `renderCard`'s structure
  rather than adding a third variant.
