# internal/auth

Authentication and the `Principal` abstraction that decouples handlers from the
credential mechanism.

- `principal.go` — `Principal{ID, Subject, Source, Scopes}` plus context
  helpers `WithPrincipal` / `FromContext`. Handlers read only this type.
- `token.go` — `Prefix = "ml_"`; `Generate()` creates a random 32-byte token,
  returning the raw value (shown once), its SHA-256 hex hash and an 8-char
  display prefix; `Hash()` hashes raw tokens for lookup/storage.
- `middleware.go` — `Authenticator.Middleware` runs the configured strategies in
  order (`token`, `proxy`) and injects a principal on success, otherwise returns
  401 with `WWW-Authenticate` and a problem+json body. Token auth validates the
  Bearer header, checks `token_hash` and revocation, and throttles `last_used_at`
  updates to once per minute. Proxy auth requires the request's IP to fall within
  a `MEDIALINK_TRUSTED_PROXIES` CIDR, then reads the first configured identity
  header. OIDC is planned as another strategy; no handler changes needed.
- `token_test.go` — token generation/hash tests.

Only the hash and prefix are ever stored; never log or persist raw tokens.
