# Passkey protection: Pocket ID + Cloudflare Tunnel

Media Link keeps `ml_` API tokens but can also sign users in with a passkey
through a self-hosted [Pocket ID](https://pocket-id.org) instance. Media Link is
a **confidential OIDC relying party**: authorization code + PKCE (S256), verified
ID tokens, and revocable server-side sessions in an `HttpOnly` cookie.

```
Browser ──HTTPS──► Cloudflare edge ──tunnel──► cloudflared container
                                                  │
                     ┌────────────────────────────┼──────────────────────┐
                     ▼                            ▼                      │
             media.oonraid.com            auth.oonraid.com                 │
             (medialink:8080)             (pocketid:1411)                   │
                     │                            │                      │
                     │  /authorize → /auth/oidc/callback                   │
                     └────────────────────────────┘                      │
             Media Link ──server-to-server──► Pocket ID token endpoint     │
```

Handlers never see the credential mechanism: every strategy produces an
`auth.Principal` in the request context. See `internal/auth`, `internal/oidc`
and `internal/store` (sessions) for the implementation.

## 1. Cloudflare Tunnel (dashboard, no runtime yet)

1. Networking → Tunnels → create a remote-managed tunnel (e.g.
   `media-link-home`) and copy its token into `.env` as
   `CLOUDFLARE_TUNNEL_TOKEN`.
2. Add two published-application routes, both HTTP (Cloudflare terminates TLS):

   | Hostname | Service |
   |---|---|
   | `media.oonraid.com` | `http://medialink:8080` |
   | `auth.oonraid.com` | `http://pocketid:1411` |

   Host-based routing means no path stripping is needed.
3. Confirm both auto-created CNAMEs resolve to a `...cfargotunnel.com` target
   and that Universal SSL is active for the zone. Until `cloudflared` runs,
   the tunnel is expected to show **Inactive**.
4. Optionally enable Cloudflare's "Add visitor location headers" transform if
   you want Pocket ID audit logs to include location.

## 2. Pocket ID setup

1. Deploy `pocketid` with `APP_URL=https://auth.oonraid.com`, a generated
   `POCKETID_ENCRYPTION_KEY` (`openssl rand -base64 32`), signups disabled and
   `TRUSTED_PLATFORM=CF-Connecting-IP`.
2. Open `https://auth.oonraid.com/setup`, create the admin account, then enroll
   **two** passkeys before doing anything else: your daily device and a backup
   (synced password-manager passkey or security key).
3. Keep `WEBAUTHN_ALLOW_SYNCED_PASSKEYS=true` and
   `WEBAUTHN_USER_VERIFICATION=required`; choose a session duration (e.g. 60
   minutes). These can be set in the admin UI or via env with
   `UI_CONFIG_DISABLED=true`.
4. Administration → OIDC Clients → Add OIDC Client:
   - Name: `Media Link`; Type: **Confidential** (the backend holds the secret).
   - Callback URL: `https://media.oonraid.com/auth/oidc/callback`.
   - Scopes: `openid profile email`.
   - Access: selected user groups (your own group, or all users for a
     single-owner instance); optionally skip the consent screen.
   - Copy the **Client ID** and **Client Secret** (shown once) into `.env`.
5. Start `cloudflared`; the tunnel should become **Healthy**. Check with
   `curl -I https://auth.oonraid.com` and
   `curl https://media.oonraid.com/healthz` (expect `{"status":"ok"}`).

## 3. Media Link configuration

All Media Link variables are prefixed `MEDIALINK_`. When `oidc` is in
`AUTH_STRATEGIES`, the issuer, client ID, client secret and redirect URL are
required — startup fails fast otherwise. The OIDC client is built from provider
discovery at startup; identity claims are never trusted without signature,
issuer, audience, expiry and nonce verification.

| Variable | Default | Notes |
|---|---|---|
| `AUTH_STRATEGIES` | `token` | Use `token,oidc,proxy` to enable passkeys |
| `OIDC_ISSUER` | `https://auth.oonraid.com` | Provider discovery base URL |
| `OIDC_CLIENT_ID` | — | Confidential client from Pocket ID (required with `oidc`) |
| `OIDC_CLIENT_SECRET` | — | Client secret from Pocket ID (required with `oidc`) |
| `OIDC_REDIRECT_URL` | `https://media.oonraid.com/auth/oidc/callback` | Must exactly match the registered callback |
| `OIDC_SCOPES` | `openid,profile,email` | **Comma-separated** list |
| `SESSION_COOKIE_NAME` | `ml_session` | Cookie holding the opaque session ID |
| `SESSION_DURATION` | `24h` | Session and cookie lifetime |
| `SESSION_SECURE` | `true` | Keep `true` in production (HTTPS only) |
| `SESSION_SAMESITE` | `lax` | `lax`, `strict` or `none` |
| `TRUSTED_PROXIES` | — | Required if `proxy` is enabled; CIDR allowlist only |

`.env.example` is a secret-free template; copy it to `.env` and fill in the
values. Never commit `.env`, the client secret, the encryption key or the
tunnel token.

## 4. Compose wiring

`compose.yaml` ships all three services on one network with two named volumes
(`medialink-data`, `pocketid-data`). The essential OIDC wiring is:

```yaml
services:
  medialink:
    environment:
      MEDIALINK_AUTH_STRATEGIES: token,oidc,proxy
      MEDIALINK_TRUSTED_PROXIES: 172.16.0.0/12
      MEDIALINK_OIDC_ISSUER: https://auth.oonraid.com
      MEDIALINK_OIDC_CLIENT_ID: ${MEDIALINK_OIDC_CLIENT_ID}
      MEDIALINK_OIDC_CLIENT_SECRET: ${MEDIALINK_OIDC_CLIENT_SECRET}
      MEDIALINK_OIDC_REDIRECT_URL: https://media.oonraid.com/auth/oidc/callback
      MEDIALINK_OIDC_SCOPES: openid,profile,email
      MEDIALINK_SESSION_COOKIE_NAME: ml_session
      MEDIALINK_SESSION_DURATION: 24h
      MEDIALINK_SESSION_SECURE: "true"
      MEDIALINK_SESSION_SAMESITE: lax
    volumes:
      - medialink-data:/data

  pocketid:
    image: ghcr.io/pocket-id/pocket-id:v2
    environment:
      APP_URL: https://auth.oonraid.com
      ENCRYPTION_KEY: ${POCKETID_ENCRYPTION_KEY}
      TRUSTED_PLATFORM: CF-Connecting-IP
      TRUST_PROXY: "172.16.0.0/12"
      ALLOW_USER_SIGNUPS: disabled
      ALLOW_INSECURE_CALLBACK_URLS: "false"
    volumes:
      - pocketid-data:/app/data

  cloudflared:
    image: cloudflare/cloudflared:latest
    command: tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN}
    depends_on: [medialink, pocketid]

volumes:
  medialink-data:
  pocketid-data:
```

Bring everything up with `docker compose up -d --build` and confirm with
`docker compose ps` and `docker compose config`.

## 5. Sign-in, sessions and sign-out

- **Login:** `GET /auth/oidc/login` (the UI's "Sign in with Pocket ID" button)
  generates state, nonce and a PKCE verifier, stores the verifier in a
  short-lived, mutex-protected map (10-minute TTL), saves a sanitized local
  `redirect` path in a cookie, and redirects to Pocket ID `/authorize`.
- **Callback:** `GET /auth/oidc/callback?code=...&state=...` consumes the state
  once, exchanges the code with the client secret plus `code_verifier`, verifies
  the ID token (including nonce), optionally merges userinfo claims, creates a
  DB-backed session and sets the cookie. Invalid state/nonce/signature abort the
  login before any session exists.
- **Authenticated use:** the session ID resolves to a principal with
  `Source: "oidc"`; `/api/v1/me` shows it and all `/api/v1/*` calls work with the
  cookie. `ml_` Bearer tokens continue to work for CLI/`curl` clients.
- **CSRF:** unsafe methods carrying the OIDC cookie are rejected unless
  `Origin`/`Referer`/`Sec-Fetch-Site` match the request origin; this supplements
  `SameSite` cookies. Token-only clients are unaffected.
- **Logout:** `POST /auth/oidc/logout` deletes the session, clears the cookie
  and redirects to the discovered end-session endpoint (Pocket ID fallback:
  `/api/oidc/end-session`) with the stored ID token as hint.
- **Audit:** login, callback and logout outcomes are logged via `slog` with
  subject/IP where applicable; Pocket ID logs the passkey events themselves.
  Rejected authentication attempts are logged at `warn` with
  `event=auth_failure`, a `reason` and the caller's addresses. See
  "Logging and audit trail" in the README for the IP fields and how
  `X-Forwarded-For` is trusted.

## 6. Local development (no tunnel)

Run Pocket ID at `http://localhost:1411` (`APP_URL=http://localhost:1411`) —
passkeys work on localhost without HTTPS. Run Media Link with
`MEDIALINK_OIDC_ISSUER=http://localhost:1411`,
`MEDIALINK_OIDC_REDIRECT_URL=http://localhost:8080/auth/oidc/callback`,
`MEDIALINK_SESSION_SECURE=false`, and register a separate confidential client
with that exact callback URL in Pocket ID. Then:

1. Visit `http://localhost:8080/session` → "Sign in with Pocket ID".
2. Complete the passkey prompt; confirm `/api/v1/me` reports `source: "oidc"`.
3. Sign out and back in; confirm a Bearer `ml_` token still works via `curl`.

Caveat: the WebAuthn RP ID is `localhost` locally and `auth.oonraid.com` in
production. Passkeys are bound to the RP ID, so enroll a production passkey
after cutover (your password manager can hold both).

## 7. Security checklist

- `SESSION_SECURE=true`, `SameSite=Lax`, `HttpOnly` cookie; never expose the
  session ID to JavaScript.
- CSRF `Origin`/`Referer` check on state-changing requests with cookie auth.
- `TRUSTED_PROXIES` pinned to the cloudflared subnet — never `0.0.0.0/0`.
- Pocket ID: `ALLOW_USER_SIGNUPS=disabled`,
  `ALLOW_INSECURE_CALLBACK_URLS=false`, pinned `TRUST_PROXY`, encryption key in
  `.env`/secret manager.
- Tokens are stored only as SHA-256 hashes; raw tokens are never logged.
- `/healthz`, `/readyz` and `/version` stay unauthenticated for tunnel health
  checks and expose no sensitive data; `/readyz` pings the DB.

## 8. Backup and recovery

Back up `medialink-data` (SQLite + WAL/SHM) and `pocketid-data`. Stop the
container before copying the DB, or use `sqlite3 .backup`; use `pg_dump` for
Postgres and Pocket ID's export/import for portable backups. Store the Pocket ID
encryption key separately — without it, backups are unrecoverable. Recover a
lost passkey with another enrolled device, a Pocket ID admin reset or
`STATIC_API_KEY`; as a last resort recreate the container with a fresh Pocket
ID DB (Media Link data is unaffected). Perform one test restore on a spare
machine before relying on the procedure.

## 9. Verification checklist

Run these after documentation changes to confirm the docs and implementation
stay in sync (the deployment itself was verified in the earlier phases):

- [ ] `grep -n 'OIDC_ISSUER\|OIDC_CLIENT\|OIDC_REDIRECT\|OIDC_SCOPES\|SESSION_' internal/config/config.go`
      — every documented variable is loaded and validated by `config.Load`.
- [ ] `grep -n 'auth/oidc' internal/api/server.go` — login, callback and logout
      are mounted only when `oidc` is enabled, under `OptionalAuth`.
- [ ] `grep -n 'CreateSession\|GetSession\|DeleteSession\|TouchSession' internal/store/store.go`
      — sessions are revocable and DB-backed.
- [ ] `docker compose config` — three services, two volumes, no embedded secrets.
- [ ] Check `.env.example` contains every variable above and **no** real values.
- [ ] `go test ./... && go vet ./... && go build ./...` — documentation-only
      changes must not break build or tests.
- [ ] Runtime smoke test: `curl https://media.oonraid.com/healthz` returns
      `{"status":"ok"}` unauthenticated; a signed-in browser sees `/api/v1/me`
      with `"source":"oidc"`; a Bearer `ml_` token still works via `curl`.
