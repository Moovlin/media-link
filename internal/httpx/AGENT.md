# internal/httpx

Small HTTP helpers shared by the API and auth layers.

- `Problem` — RFC 9457 problem-details shape (`type`, `title`, `status`,
  `detail`, `instance`).
- `WriteProblem` — writes `application/problem+json` with a status code.
- `WriteValidationProblem` — 400 "Invalid request" convenience wrapper.
- `WriteJSON` — writes `application/json; charset=utf-8`.
- `MethodNotAllowed` — 405 with an `Allow` header.
- `LogAndWriteError` — logs the real error server-side but returns a generic
  500 body so implementation details never leak to clients.

Keep response/error formatting consistent by routing through these helpers
instead of writing JSON directly in handlers.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
