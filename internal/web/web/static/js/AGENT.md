# static/js

Vanilla JavaScript for the UI (no build step).

- `api.js` — defines `window.MediaLinkAPI` with one helper per endpoint
  (`me`, `listItems`, `getItem`, `createItem`, `replaceItem`, `patchItem`,
  `deleteItem`, `listTags`, `createTag`, `renameTag`, `deleteTag`,
  `fetchMetadata`, `stats`). It prefixes every call with the configured API
  base/UI base path and attaches `Authorization: Bearer <token>` from
  `localStorage` (`medialink-token`). Also exposes `window.MediaLinkToken()`.
- `app.js` — UI state and rendering: client-side routing with `history.pushState`,
  filter form, item cards/detail, create/edit/delete and tag modals, metadata
  fetch action, stats rendering, sign-in, toasts and XSS-escaping `esc()` helper.
  Uses `window.MediaLink` (injected by `web.go`) for base path, sign-in
  visibility and the metadata flag.
- `htmx.min.js` — vendored minified htmx (loaded by `layout.html`).

Keep all API calls going through `api.js` so auth headers and base-path prefixing
stay consistent. Escape any server data inserted into `innerHTML`.
