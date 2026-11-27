# Behavioral JS tests

This folder holds headless-DOM tests for the client UI (vanilla JS in
`internal/web/web/static/js/`), which the Go test suite cannot exercise.

## Run

```sh
npm install       # install jsdom (dev dependency)
npm run test:js   # runs the *.test.js files listed in package.json
```

Tests load the real `app.js` into a jsdom DOM and simulate user events, then
assert the resulting DOM state. Keep `package.json` scripts (`test:js`) and
`node_modules/`/`package-lock.json` in `.gitignore`.

## Live end-to-end checks

`e2e-*.js` are not part of `npm run test:js`: they drive the real UI against a
running server, so they need a base URL, a token and (for the thumbnail check)
a page the metadata fetcher can scrape.

```sh
# start a server with metadata fetching enabled, then:
node tests/e2e-infinite-scroll.js http://127.0.0.1:8099 "$TOKEN"
node tests/e2e-thumbnail.js http://127.0.0.1:8099 "$TOKEN" https://en.wikipedia.org/wiki/Main_Page
```

`e2e-infinite-scroll.js` checks that scrolling appends the next page and that
every item without a `fetched_at` triggers a metadata fetch.
`e2e-thumbnail.js` checks that a successful auto-fetch renders the thumbnail
in the card and that the server stamps `fetched_at` so it is not fetched again.
