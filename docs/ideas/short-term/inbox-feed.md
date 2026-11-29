# Inbox feed with fast tag editing

**Window:** Short term
**Rough size:** 3–5 days (definition (a), immediate write, one page)
**Status:** Implemented — definition (a), immediate write, one page. See
[What was built](#what-was-built) at the end.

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

## What was built

Definition (a), immediate write, one page — the three recommendations in this
document were followed as written.

- **Inbox** = items carrying the `inbox` **tag**. No schema change, no
  migration. The queue is loaded oldest first (`sort=created_at&order=asc`),
  so it drains in capture order. The status is not consulted.
- **Page** at `/inbox`, with a nav link, its own template (`inbox.html`) and a
  route in `internal/web/web.go`.
- **Inline tag editor**: every card carries the tag picker permanently visible
  (no modal, no open/close round-trip). It lists *every* known tag with the
  item's own tags checked, so the tag to add is one click away.
- **Immediate write**: applying a card's tags sends `PATCH /api/v1/items/{id}`
  with only `{tags: [...]}`. The card then advances to the next one.
- **Done button**: advances a card without writing, for items whose tags are
  already right.
- **Review panel**: the session keeps a client-side undo list of what it
  changed (before → after, capped at 300 entries) and the panel can revert any
  entry by sending the previous tag list back.

### Changed after the first build

The inbox originally used the status `planned` as its membership rule. It now
uses the `inbox` **tag** instead, which changes four things:

- The queue is loaded with `tag=inbox` rather than `status=planned`. The API
  already supported the tag filter, so this needed no server change.
- The `inbox` marker is **hidden from the picker**. It is the marker that put
  the item in the queue, not one of the labels the user chose, and showing it
  would let it be unchecked by accident. It is still offered in the ordinary
  edit modal, where adding or removing it is a deliberate act.
- **Applying a card drops the marker**, so the item leaves the inbox for good
  rather than just for the session. This is still one tags-only PATCH: the API
  takes a list of tag names, so the visible names and the marker are the same
  field.
- The **Done button** does the same — it writes the item's tags without the
  marker, so an item whose tags are already right still leaves the inbox.

A per-card **"+ tag" input** was added at the same time: typing a name
creates the tag through `POST /api/v1/tags` and ticks it on that card. The
card is not written until "Apply tags" is pressed, so a pass stays at one
deliberate write per card.

### Deviations from the spec

- The picker was **not** reused as-is. `renderTagPicker` only listed the tags
  the item already had, which is right for the edit modal but useless in the
  inbox — there would be no tag to add. The inbox has its own picker
  (`renderInboxTagPicker`) that lists every known tag; `renderTagPicker` was
  still refactored to take a container so the two share the chip rendering.
- The card does not reuse `renderCard` wholesale. It reuses `cardLinkAttrs`,
  `badgeClass` and the chip markup, but an inbox card has a different body (the
  tag editor instead of the action row).

### Bugs this uncovered

Building the feature surfaced three pre-existing bugs in the tag picker that
had been silently corrupting tags. All three are fixed, and
`tests/tag-picker.test.js` locks them down:

1. **The picker never drew the item's tags as checked.** `renderTagPicker`
   rendered the checkboxes but left them all unchecked, so the picker always
   read as empty.
2. **The checked boxes were never read back.** `multi(id)` only looked at
   `<option>` elements, which is the `<select multiple>` shape; the tag picker
   is a group of `<input type=checkbox>`. `multi("e-tags")` therefore always
   returned `[]`, and **saving any item in the edit modal dropped all of its
   tags**.
3. **Tag ids were written where the API wants names.** The API's `tags` field
   takes names — the store looks a tag up by name and creates it when it is
   missing. Sending an id created a new tag literally named after the UUID
   (`61d6df75-ab56-4c58-9c41-b14ea05809ee`) and attached the item to it.

The fix for the third one is `tagNamesFromIds`, used by both the inbox and the
edit modal, plus `ensureTags` so the tag list is in the cache before a write
resolves names. The tag list is fetched lazily when a picker is opened rather
than at boot, so pages that never touch tags make no extra request.

### Tests

- `internal/web/web_test.go` — `GET /inbox` renders 200 with the queue
  container and a closed review panel; the nav link is on every page.
- `tests/inbox-feed.test.js` — the queue loads items tagged `inbox` oldest
  first and leaves untagged items out; the marker is hidden from the picker; a
  tag change sends a tags-only PATCH, drops the marker and advances; "Done"
  drops the marker too; the review panel lists and reverts a change (the
  revert restores the marker, so the item comes back); a failed write keeps
  the card; a new tag is created on a card and ticked without writing; the
  client never sends ids.
- `tests/tag-picker.test.js` — the picker draws the item's tags checked, and
  saving the edit modal keeps them.
