# web/templates

Go `html/template` files for the server-rendered UI. Each page file defines an
entry-point block named after the page (`index`, `item`, `tags`, `stats`,
`inbox`, `session`) that includes `layout`, plus a `*Body` block with the markup.

- `layout.html` — shared shell: `<head>` (CSS links and injected
  `window.MediaLink` config), topbar with nav + auth slot, `<main class="content">`,
  footer, and the script tags for htmx/api.js/app.js.
- `index.html` — list/dashboard: filter form, items container, the scroll
  sentinel that triggers loading the next page, load-more button, and
  create/edit/delete modals. The create modal carries a tag picker
  (`#c-tags`) with a suggestion row below it (`#c-suggestions`). The edit
  modal carries a short picker (`#tag-picker-e` — the item's own tags plus
  the recommended ones) and the tag search (`#tag-search-input-e`,
  `#tag-search-list-e`, `#tag-search-prompt-e`); it has no separate
  suggestion row, because the picker carries the recommendations itself. The
  picker and the search are addressed by a "scope" suffix that `app.js`
  shares with the inbox cards.
- `inbox.html` — inbox page: the triage queue container, the scroll sentinel
  and load-more button that pull in the next page of the queue, and the review
  panel that lists the changes made during the session. The sentinel and the
  button have their own ids (`#inbox-sentinel`, `#inbox-load-more-wrap`,
  `#inbox-load-more`) rather than the main list's, because the two pages share
  one document. It also includes the shared `deleteModal`, because a card's
  "Ignore" button opens that confirmation.
- `item.html` — item detail shell plus an inline edit form.
- `tags.html` — tags table and new/rename tag modal.
- `stats.html` — stats container fed by `app.js`.
- `session.html` — token sign-in form.

`internal/web/web.go` executes these by `{{define}}` name, not file name. Pages
are mostly empty shells: `app.js` populates them from the API. Element IDs are
the contract between templates and `app.js` — change them together.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
