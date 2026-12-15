# static/js

Vanilla JavaScript for the UI (no build step).

- `api.js` — defines `window.MediaLinkAPI` with one helper per endpoint
  (`me`, `listItems`, `getItem`, `createItem`, `replaceItem`, `patchItem`,
  `deleteItem`, `itemTagSuggestions`, `tagSuggestions`, `listTags`, `createTag`,
  `renameTag`, `deleteTag`, `fetchMetadata`, `listFeeds`, `createFeed`,
  `updateFeed`, `deleteFeed`, `refreshFeed`, `listQueue`, `createQueueEntry`,
  `nextQueueEntry`, `reorderQueueEntry`, `deleteQueueEntry`, `restoreQueueEntry`,
  `stats`, `changes`). It prefixes every
  call with the configured API base/UI base path and attaches `Authorization:
  Bearer <token>` from `localStorage` (`medialink-token`). Every result also
  carries `changeToken`, the `X-Change-Token` header a successful mutation reports
  for the state it wrote. Also exposes `window.MediaLinkToken()`.
  A 401 is not an answer this file can act on: it knows about auth headers and
  the base path, not about pages. So it announces the failure on `window` as
  `medialink:unauthorized` (detail `{ status: 401, path }`) and lets `app.js`
  decide what happens next. It dispatches before the promise resolves, so a
  caller never renders a response the redirect has already invalidated.
  `stats` takes the same filter object as `listItems` (`q`, `statuses`,
  `types`, `tag`, `min_rating`, `max_rating`, mapped to the same wire names)
  and omits empty values, so an unfiltered call sends no query string at all
  and the statistics page keeps its whole-library overview.
- `app.js` — UI state and rendering: client-side routing with `history.pushState`,
  filter form, item cards/detail, create/edit/delete and tag modals, metadata
  fetch action, stats rendering, sign-in, toasts and XSS-escaping `esc()` helper.
  Uses `window.MediaLink` (injected by `web.go`) for base path, sign-in
  visibility and the metadata flag.
  The **media type bar** shows how the items matching the *currently selected
  filters* break down by type, not the whole library: the bar's counts come
  from a filtered `/api/v1/stats` request carrying the same filters as the
  list. So a status, type, tag, rating or search filter narrows the counts,
  and with a type filter active the other types are genuinely zero.
  A type with **no** items under the active filters is left out of the bar
  altogether — no segment and no line in the legend — so the bar only ever
  names the types that are actually there. When nothing matches at all, the
  bar section says so (`#type-bar-empty`) instead of showing an empty strip
  that would read as a broken bar. The note distinguishes an empty library
  ("No items yet.") from items that are merely filtered out ("No items match
  the current filters."), and stays neutral until the unfiltered stats
  response says which it is, so the same boot race as the list's empty-state
  copy cannot leave it wrong. Because a type filter with no matches no longer
  has a segment to show it is on, the active media-type filter is also drawn
  as a removable chip in the search bar (`#f-type-filter`), like the tag
  filter chip, so it stays visible and can be taken back while the filter
  panel is collapsed. A type the filters exclude is still reachable through
  the media-type select, which is built from the whole library.
  That needs two `/stats` requests, because the two answers are different:
  an **unfiltered** one enriches the media-type list (a filtered response
  would drop the types that currently have no matches, and they could then
  never be filtered by) and supplies the status counts the empty-state copy
  uses (which describes the whole library, not the filtered list); a
  **filtered** one supplies the bar's counts. The filtered request is
  debounced, so typing in the search field does not fire one per keystroke,
  and a stale response is dropped rather than overwriting newer counts.
  The bar keeps its previous numbers while a request is in flight and after a
  failed one, so it never blanks.
  The item list is paginated with the API's cursor (`next_cursor`/`has_more`).
  A sentinel element below the list is watched with `IntersectionObserver`; when
  it scrolls into view the next page is fetched and appended, so pagination is
  invisible to the user. The "Load more" button stays as a keyboard-accessible
  fallback for environments without `IntersectionObserver`.
  Items whose `fetched_at` is null and that have a URL get their metadata
  fetched automatically when their page loads, so thumbnails fill in as the
  user scrolls. These fetches run two at a time to stay within the server's
  per-user metadata rate limit, and a card is updated in place when its fetch
  succeeds.
  A **cross-tab sync** poller (`API.changes()` every 3s, started with the
  principal and cleared on sign-out) reloads whatever the current page shows when
  the server's change token moves, so an edit made in another tab appears without
  a manual reload. Three guards keep it from fighting the tab's own writes: at most
  one poll in flight, a mutation's `X-Change-Token` response (or, without one,
  swallowing the next observed difference) sets the baseline, and a poll that was
  already in flight when a mutation landed is discarded rather than moving the
  baseline backwards. A failed poll changes nothing at all.
  A **401 from any API call** means the session is gone — a revoked token and an
  expired OIDC cookie look the same from here — so the UI drops the stored token,
  tears the poller down and does a full page load to `/session` with the current
  path as `?redirect=`, which re-runs the server guard and returns the user
  straight back if the cookie is still valid. The OIDC cookie itself is the
  server's to manage and is never touched. Only the first 401 navigates: when
  several requests fail at once the browser must not fire competing page loads,
  so a latch closes after the first redirect and stays closed (the redirect is a
  page load; the next page starts fresh). The sign-in page is the one place that
  must not bounce — an anonymous visitor's own `/stats` request answers 401 there
  — and `goToSignIn()` already finds nothing to do when the current path is
  `/session`, so the page the user is being sent to is never itself redirected.
  A 403, a 500 or a dropped connection is not a 401 and leaves both the token and
  the page alone. The boot-time `/me` probe is the one exception, and it is the
  old behaviour rather than a new one: it has always returned an anonymous
  visitor to the sign-in page on any answer that is not a success, so a 403 or a
  500 from `/me` still goes there.
- The **inbox** (`/inbox`) is a triage queue of items carrying the `inbox` tag,
  oldest first. Each card carries an inline tag editor that is always visible, so
  a tag change needs no modal: applying it writes a tags-only `PATCH`, records the
  before/after in a client-side undo list, and advances the queue to the next card.
  A "Done" button does the same for items whose tags are already right. The
  review panel lists what the session changed and can revert any of it. The
  `inbox` marker is hidden from the picker and is dropped from the write, so
  applying a card takes the item out of the inbox for good.
- Each inbox card also carries an **"Ignore"** button for the items the user
  does not care about. It does not tag anything: it opens the *shared* delete
  confirmation and, once confirmed, deletes the item outright
  (`DELETE /api/v1/items/{id}`). The confirmation is the shared `#delete-modal`
  the main list and the detail page use, so there is one delete flow in the
  app, not two. That means `inbox.html` includes the `deleteModal` template.
  Two details make the shared flow work from the inbox:
  - `openDelete` looks the title up in `itemsById` **or** in the inbox queue
    (`inboxItemById`). The inbox keeps its own copy of the items, so without
    the second lookup the confirmation would name a raw id instead of the
    item's title.
  - `confirmDelete` calls `dropInboxItem`, which splices the item out of
    `inboxQueue` and drops its cached recommendations. The queue is updated
    **in place** rather than reloaded, so the rest of the pass keeps its cards
    and the user's pending tag ticks. No reload is needed either: the item is
    gone from the server, so it cannot come back with the next page.
    An ignored item is counted in `inboxIgnored`, apart from the triaged ones
    in `inboxDone`: it was thrown away rather than triaged, so the empty-state
    message reports the two separately ("1 item triaged, 1 ignored").
- The inbox **paginates** like the main list: it asks for the `inbox` tag oldest
  first and follows the API's `next_cursor`, so a queue longer than one page
  loads as the user scrolls. The sentinel and the "Load more" button are the
  inbox's own elements (`#inbox-sentinel`, `#inbox-load-more-wrap`,
  `#inbox-load-more`), separate from the main list's, because both pages share
  one document. The cursor lives outside the queue, so triaging a card — which
  removes it from the queue and redraws it — does not disturb it; only a full
  reload (a change in another tab) starts again at page one, since a stale
  cursor would otherwise skip the items in between.
- Each inbox card shows its **recommended tags** inside its picker, fetched
  from the existing `GET /api/v1/items/{id}/tag-suggestions` endpoint (the
  same signal the edit and create modals use). The endpoint runs three
  aggregate queries per item, so the requests are queued and two run at a
  time. A recommendation is an offer, not an application: it is drawn as an
  unchecked checkbox and ticking it is all it takes, while the write still
  waits for "Apply tags". The recommendations are cached per item, because
  the queue rebuilds its cards on every change.
- The inbox card's picker is the **same short list the edit modal shows**: the
  item's own tags (checked) plus the recommended ones (unchecked), and
  nothing else. Everything else is reached through the search field below it.
  The card shows a loading note until its recommendations come back, and the
  "Based on N similar items" note trails the tags.
- The per-card **search field** is a combobox over the known tags: it filters
  as you type, the arrow keys move a highlight, Enter applies the highlighted
  match, and Enter with no match creates the tag and offers it ("Add
  \<what you typed\>").
  Tags the card already carries are left out of the results, and so is the
  `inbox` marker.
- The **tag search** is one implementation used in two places: the inbox cards
  and the edit modal. It is written against a "scope" — a name used as the
  suffix on the element ids (`tag-picker-<scope>`, `tag-search-input-<scope>`,
  `tag-search-list-<scope>`, `tag-search-prompt-<scope>`) — so both places
  share it. The inbox's scopes are the item ids; the edit modal's scope is
  `e`. `tagSearchOptions` is where they differ: the inbox hides the `inbox`
  marker from its results, the edit modal shows it (that is where an existing
  item is moved into the inbox).
- **Tag ids vs names:** the pickers work in tag **ids** (a checkbox value), but
  the API's `tags` field takes **names** — the store looks a tag up by name and
  creates it when it is missing, so sending an id creates a tag literally named
  after the UUID. Every write therefore translates ids to names on the way out
  (`tagNamesFromIds`), and the tag list has to be in the cache first
  (`ensureTags`). The list is fetched lazily when a picker is opened, not at
  boot.
- The **edit modal's picker** is deliberately short: the item's own tags plus
  the ones the server recommends, and nothing else. Everything else is reached
  through the search field below it. The recommendation endpoint only returns
  tags the item does *not* already have, so the item's own tags are added by
  the picker itself — without that they would not be listed and could not be
  unticked. The picker shows a loading note while the recommendation request
  is in flight, and carries the "Based on N similar items" note. The edit modal
  has no separate suggestion-chip row: it would only repeat what the picker
  already shows. The create modal still has one (`#c-suggestions`).
- **Tag auto-suggestions:** both the edit modal and the create modal show a row
  of dimmed suggestion chips below the tag picker. The edit modal fetches
  `GET /api/v1/items/{id}/tag-suggestions` when it opens; the create modal
  debounces `GET /api/v1/tag-suggestions?url=...&type=...` as the URL is typed
  and re-fetches when the media type changes. Clicking a suggestion chip toggles
  the named tag into/out of the picker. Accepting a suggestion is a prefill
  only — the normal Save/Create write is still the single mutation. Suggestions
  are non-critical: a failed fetch is silent and never blocks editing.
  When there are two or more suggestions, a muted "Based on N similar items"
  note trails the chips, so the tags lead and their provenance follows. A lone
  suggestion shows no note — there is nothing to compare it against.
- The **queue page** (`/queue`) shows the active queue's head as one large
  player card and the rest under "Up next". A `metadata.embed_url` is embedded
  in a 16:9 iframe only when it parses as an `http:`/`https:` URL — the value
  comes from a scraped page, so a `javascript:` or `data:` URL must never reach
  `src` — and anything else falls back to the thumbnail. Every server value
  goes through `esc()`.
  "Next" consumes the head; "Up next" rows carry move-up/move-down (disabled at
  the ends) and remove; the "Consumed" section lists the history with Restore
  (which puts it back at the end) and is hidden when empty. Every mutation
  re-fetches the queue and adopts the response's change token, so the API stays
  the source of truth for order and membership.
- **Add to queue** is one document-level delegate over `[data-queue-add]`: the
  card button reads "Queue", the detail button "Add to queue", and both settle
  to "Queued". A 409 ("already queued") settles the button instead of showing
  an error; a failure restores the label. The button is disabled before the
  request goes out, so a double-click cannot send two.
- The **quick status control** turns a card's status badge into a menu of the
  four statuses, on the main list cards and on the inbox cards. The badge is a
  `<button>` (`[data-status-menu]`) carrying the item id; the menu next to it
  holds one `[data-status="…"]` option per status, marked up as a `menu` with
  `menuitemradio` options so the current one is the `aria-checked` one. Both
  card renderers draw it through one helper (`statusMenuHTML`), so the two
  surfaces cannot drift apart.
  Picking a status writes `PATCH /api/v1/items/{id}` with `{status}` only —
  the same endpoint the edit modal uses, so there is no second way to set a
  status. The badge is left untouched until the server confirms, so a failed
  write needs no revert and simply toasts the error.
  The card is updated **in place**: the list is not reloaded and the card is
  not removed, even when the new status no longer matches the active filter —
  a card must not vanish from under the cursor that just clicked it. The
  update also rewrites the card's `data-card-signature`, because the signature
  covers the status and a stale one would make the next cross-tab poll treat
  the card as changed and re-animate it.
  The menu closes on a pick, on Escape (which returns focus to the badge), on
  a click outside it, on a scroll, and whenever the card it belongs to is
  redrawn or removed — an open menu must never outlive its card. Only one
  menu is open at a time.
- `/queue` is in the cross-tab refresh scope (`visibleScope` returns
  `{queue:true}`), so a queue change in another tab re-renders the page.
- `htmx.min.js` — vendored minified htmx (loaded by `layout.html`).

- The **feeds** page (`/feeds`) lists subscriptions with the title (or URL), the
  URL as a link, the tags, the assigned media type (or "Auto" when the feed
  infers per entry), the last fetch time and, when the feed has a
  `last_error`, the error under the title. Add/edit uses a modal with a URL, an
  optional per-feed interval (`0` = use the global interval), a media type
  select (`Infer from entry` keeps the per-entry inference) and a plain
  comma-separated tag field. A row can be refreshed now (toasts how many items
  were created), edited, or deleted.
  Deletion is a **two-step inline confirmation** — the first click arms the
  Delete button (`data-confirm="1"`) and switching to any other Delete button
  disarms it, the second click performs the delete. The shared item delete modal
  is bound to item ids and titles, and a feed needs neither a dialog nor a
  second piece of state. Every mutation adopts the response's change token and
  re-renders the list; all server values are escaped with `esc()`.

Keep all API calls going through `api.js` so auth headers and base-path prefixing
stay consistent. Escape any server data inserted into `innerHTML`.

- `hide()` takes an element **id**, but the Escape handler closes the open
  modals with `querySelectorAll(".modal-overlay:not([hidden])").forEach(hide)`,
  and `forEach` hands it the *element*. `hide` therefore accepts either: an
  element is used as it is, an id is looked up. Without that, Escape closed
  nothing at all — `getElementById(element)` finds no element.
- The Escape handler only touches `#filter-advanced` and `#f-toggle` after
  looking them up. They exist on the list page only, so reading `.hidden` off
  the missing one threw a `TypeError` on every Escape on the other pages.
- A modal overlay covers the whole viewport (`position: fixed; inset: 0`), so
  only one modal is ever reachable and the shared `deletingId` cannot be
  confused by a second one being opened behind it.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
