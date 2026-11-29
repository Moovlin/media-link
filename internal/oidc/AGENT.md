# internal/oidc

Native OIDC relying party for passkey sign-in (authorization code + PKCE).

- `client.go` — `NewClient` runs provider discovery and builds the oauth2
  config. The provider handles JWKS fetch/caching and ID token signature,
  issuer, audience and expiry checks.
  - `AuthCodeURL(state, nonce)` stores a random PKCE verifier keyed by state
    (10-minute TTL, mutex-protected, pruned by a background goroutine) and
    returns the authorize URL with `nonce`, `code_challenge` and S256.
  - `Exchange(ctx, code, state)` consumes state once, sends `code_verifier`,
    and returns the access token, raw ID token and expected nonce.
  - `VerifyIDToken` checks the nonce claim and extracts subject/email/name.
  - `UserInfo` fetches profile claims and checks the returned subject matches
    the ID token.
  - `EndSessionURL` uses the discovered `end_session_endpoint` (falls back to
    Pocket ID's `/api/oidc/end-session`) for logout.
  - `RandomString` provides cryptographically random state/nonce values.
  - Call `Close()` on shutdown to stop the cleanup goroutine.

Failures never fall back to unverified identity: invalid state, nonce or ID
token signature abort the login before a session is created.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
