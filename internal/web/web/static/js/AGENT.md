# static/js

Vanilla JavaScript for the UI (no build step).

- `api.js` — defines `window.MediaLinkAPI` with one helper per endpoint
  (`me`, `listItems`, `getItem`, `createItem`, `replaceItem`, `patchItem`,
  `deleteItem`, `itemTagSuggestions`, `tagSuggestions`, `listTags`, `createTag`,
  `renameTag`, `deleteTag`, `fetchMetadata`, `stats`, `changes`). It prefixes every
  call with the configured API base/UI base path and attaches `Authorization:
  Bearer <token>` from `localStorage` (`medialink-token`). Every result also
  carries `changeToken`, the `X-Change-Token` header a successful mutation reports
  for the state it wrote. Also exposes `window.MediaLinkToken()`.
- `app.js` — UI state and rendering: client-side routing with `history.pushState`,
  filter form, item cards/detail, create/edit/delete and tag modals, metadata
  fetch action, stats rendering, sign-in, toasts and XSS-escaping `esc()` helper.
  Uses `window.MediaLink` (injected by `web.go`) for base path, sign-in
  visibility and the metadata flag.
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
- The **inbox** (`/inbox`) is a triage queue of items carrying the `inbox` tag,
  oldest first. Each card carries an inline tag editor that is always visible, so
  a tag change needs no modal: applying it writes a tags-only `PATCH`, records the
  before/after in a client-side undo list, and advances the queue to the next card.
  A "Done" button does the same for items whose tags are already right. The
  review panel lists what the session changed and can revert any of it. The
  `inbox` marker is hidden from the picker and is dropped from the write, so
  applying a card takes the item out of the inbox for good. A per-card input
  creates a tag that does not exist yet and ticks it on that card.
- **Tag ids vs names:** the pickers work in tag **ids** (a checkbox value), but
  the API's `tags` field takes **names** — the store looks a tag up by name and
  creates it when it is missing, so sending an id creates a tag literally named
  after the UUID. Every write therefore translates ids to names on the way out
  (`tagNamesFromIds`), and the tag list has to be in the cache first
  (`ensureTags`). The list is fetched lazily when a picker is opened, not at
  boot.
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
- `htmx.min.js` — vendored minified htmx (loaded by `layout.html`).

Keep all API calls going through `api.js` so auth headers and base-path prefixing
stay consistent. Escape any server data inserted into `innerHTML`.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
