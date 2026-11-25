# internal/web

Server-rendered web UI package. Pages are Go `html/template` files and assets
are embedded with `//go:embed web`; there is no JS build step.

- `web.go` — `New(cfg, version)` parses `web/templates/*.html` and builds a
  `UIConfig` (API base, UI base path, sign-in visibility, metadata flag,
  version). `ServeHTTP`/`Serve` route on the (base-path-stripped) request path:
  `/` → index, `/item/{id}` → item, `/tags`, `/stats`, `/session`; `render()`
  executes the named `{{define}}` block with title, active path, principal and
  config. `WebFS` is the embedded FS consumed by `internal/api` for static files.
- `web/README.md` — notes on the dark design system in `static/css/app.css`.
- `web/templates/` — page templates; `web/static/` — CSS and JS assets.
- `web_test.go` — page rendering, principal/no-token-auth configs, hidden
  element styling, injected client config. `zz_dump_test.go` renders a page dump
  for inspection.

The UI talks to the JSON API via `static/js/api.js` and never depends on how the
principal was obtained (token now, proxy/OIDC later) — identity comes from
`/api/v1/me`.
