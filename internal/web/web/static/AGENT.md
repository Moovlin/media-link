# internal/web/web/static

Browser assets embedded into the binary and served at `/static/*` by
`internal/api`. No bundler or npm is involved — files are served as-is.

- `css/app.css` — the single hand-written stylesheet/design system.
- `js/api.js` — `window.MediaLinkAPI` fetch wrapper (auth header, base-path
  prefixing, JSON parsing) and `MediaLinkToken` localStorage accessor.
- `js/app.js` — UI logic: routing, filters, item cards/detail, modals, tags,
  stats, toasts and sign-in; reads runtime config from `window.MediaLink`.
- `js/htmx.min.js` — vendored minified htmx.

Any asset added here is automatically embedded and publicly accessible; keep it
free of secrets and keep paths absolute (`/static/...`) so they work under a
configured UI base path.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
