# Behavioral JS tests

This folder holds headless-DOM tests for the client UI (vanilla JS in
`internal/web/web/static/js/`), which the Go test suite cannot exercise.

## Run

```sh
npm install       # install jsdom (dev dependency)
npm run test:js   # runs tests/*.js
```

Tests load the real `app.js` into a jsdom DOM and simulate user events, then
assert the resulting DOM state. Keep `package.json` scripts (`test:js`) and
`node_modules/`/`package-lock.json` in `.gitignore`.
