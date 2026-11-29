# internal/web/web

Root of the embedded web assets, pulled into the binary by
`//go:embed web` in `internal/web/web.go`. Reserve this tree for files that
must ship inside the Go binary (distroless image has no external assets).

- `templates/` — Go HTML templates (page `{{define}}` blocks).
- `static/` — CSS and JavaScript served by `/static/*` via `http.FileServer`.
- `README.md` — design-system notes for `static/css/app.css`.

Note: `layout.html` references `/static/css/htmx.min.css`, which is not present
in this tree (only `app.css` exists); harmless but worth knowing if you touch
the static pipeline. This directory must not be added to `.dockerignore` —
`go:embed` reads it at build time.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
