# internal/auth

Authentication and the `Principal` abstraction that decouples handlers from the
credential mechanism.

- `principal.go` — `Principal{ID, Subject, Source, Scopes}` plus context
  helpers `WithPrincipal` / `FromContext`. Handlers read only this type.
- `token.go` — `Prefix = "ml_"`; `Generate()` creates a random 32-byte token,
  returning the raw value (shown once), its SHA-256 hex hash and an 8-char
  display prefix; `Hash()` hashes raw tokens for lookup/storage.
- `middleware.go` — `Authenticator.Middleware` runs the configured strategies in
  order (`token`, `oidc`, `proxy`) and injects a principal on success, otherwise
  returns 401 with `WWW-Authenticate` and a problem+json body. Token auth
  validates the Bearer header, checks `token_hash` and revocation, and throttles
  `last_used_at` updates to once per minute. OIDC auth resolves the session
  cookie through `store.GetSession`, checks expiry, throttles `last_used_at`
  and produces `Principal{ID: "oidc:"+subject, Source: "oidc"}`. Proxy auth
  requires the request's IP to fall within a `MEDIALINK_TRUSTED_PROXIES` CIDR,
  then reads the first configured identity header.
  `OptionalAuth` attaches a principal when present but never rejects (used by
  the sign-in page and OIDC endpoints). `PageAuth` attaches a principal to
  server-rendered pages and redirects anonymous visitors to the sign-in page
  with a `?redirect=` return URL; the sign-in page stays outside it so a token
  stored in the browser can still be entered. Rejected requests are logged by
  `logAuthFailure` at WARN with `event=auth_failure`, `reason`, `ip`,
  `peer_ip`, `xff_trusted` and `user_agent`, so credential probing is
  visible with the caller's address. `CSRF` rejects unsafe methods
  that carry the OIDC cookie unless `Origin`/`Referer`/`Sec-Fetch-Site` match
  the request origin;
  token-only API clients are unaffected.
- `token_test.go` — token generation/hash tests.
- `middleware_test.go` — OIDC session principal, expired-cookie clearing,
  optional auth and CSRF tests.

Only the hash and prefix are ever stored; never log or persist raw tokens.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
