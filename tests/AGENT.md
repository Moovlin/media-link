# tests/

Behavioral JS tests for the client UI (`internal/web/web/static/js/`), which
the Go test suite cannot exercise. See `README.md` here for how to run them.

- `*.test.js` — headless-DOM tests, loaded into a jsdom document with the real
  `app.js`; they simulate user events and assert the resulting DOM state. Run
  via `npm run test:js` (the list lives in `package.json`).
- `e2e-*.js` — live end-to-end checks against a running server; not part of
  `test:js`. They need a base URL, a token, and (for the thumbnail check) a
  page the metadata fetcher can scrape.
- `e2e-tag-suggestions.js` — drives the real client against a live server to
  check the whole tag-suggestion chain, including that a tag reaches the API
  by name rather than by id. It seeds its own items under a unique host.

Temporary artifacts these scripts produce (scratch fixtures, downloaded pages,
captured HTML, logs) belong under `/tmp/media-link/` — see the root `AGENT.md`.
Do not write scratch output into this directory or anywhere else in the
repository tree.
