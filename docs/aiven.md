# Deploy to Aiven Runtime

Media Link runs on [Aiven Runtime](https://aiven.io/docs/products/runtime) as a
Compose application alongside an Aiven-managed PostgreSQL service.

The manifest lives at `deploy/compose.aiven.yaml`, with wrapper Dockerfiles for
the two services that Aiven cannot deploy from a plain `image:` reference.

## Why a separate compose file

Aiven Runtime has two rules that the default `compose.yaml` does not follow:

- **Applications must be built, not pulled.** Aiven does not deploy an
  application from the `image:` property; it needs `build:` pointing at a
  Dockerfile in the repository. Pocket ID and cloudflared therefore get a
  Dockerfile whose only job is to name the upstream image in its `FROM`
  instruction.
- **Only named volumes.** Aiven Runtime is a hosted platform and rejects
  relative host bind paths, so the manifest uses named volumes only.

The default `compose.yaml` stays untouched and remains the local deployment.
`deploy/compose.aiven.yaml` is a 1:1 adaptation of it.

## Layout

```
deploy/
  compose.aiven.yaml        Aiven Runtime manifest
  medialink/Dockerfile      Media Link itself (built from the repository root)
  pocketid/Dockerfile       FROM ghcr.io/pocket-id/pocket-id:v2
  cloudflared/Dockerfile    FROM cloudflare/cloudflared:latest
```

Relative paths in a compose file resolve from the compose file's own directory
(`deploy/`), and `build.dockerfile` resolves from the build context. So
`medialink` uses `context: ..` to reach the repository root, where the Go
sources live, and reads its Dockerfile from `deploy/medialink/Dockerfile`; the
two wrapper services use `context: ./pocketid` and `context: ./cloudflared`.

## Why the Dockerfiles live under deploy/

Aiven scans the repository for manifest files by name. A root-level
`Dockerfile` is detected as a standalone single-application manifest and is
offered as the default deployment ahead of the compose manifest. Keeping every
Dockerfile under `deploy/` leaves `deploy/compose.aiven.yaml` as the only
candidate the user has to choose.

`build.dockerfile` resolves relative to the build context (the repository
root), while `context` resolves relative to the compose file's own directory.
That is why the manifest names `deploy/medialink/Dockerfile` and not
`medialink/Dockerfile`.

## Deploy

1. Push the branch to GitHub.
2. In the Aiven Console: **Runtime** → **Deploy application**.
3. Select the GitHub account, repository and branch.
4. Choose `deploy/compose.aiven.yaml` as the manifest file and click **Scan**.
   The repository has no root `Dockerfile`, so `deploy/compose.aiven.yaml` is
   the manifest Aiven offers.
5. Review the detected applications and the suggested PostgreSQL service and
   integration. Aiven ignores the `postgres:17-alpine` version and uses the
   latest stable release; change the plan in the Console if needed.
6. Set the environment variables listed below under **Environment variables**.
7. **Deploy**.

## Environment variables

Set these on the application after the first scan. Secrets are marked as
secret so they are not shown in plain text.

| Variable | Service | Description |
|---|---|---|
| `MEDIALINK_OIDC_CLIENT_ID` | medialink | Confidential OIDC client ID from Pocket ID |
| `MEDIALINK_OIDC_CLIENT_SECRET` | medialink | Confidential OIDC client secret |
| `POCKETID_ENCRYPTION_KEY` | pocketid | `openssl rand -base64 32`; without it backups are unrecoverable |
| `CLOUDFLARE_TUNNEL_TOKEN` | cloudflared | Remote-managed tunnel token |

`MEDIALINK_OIDC_ISSUER`, `MEDIALINK_OIDC_REDIRECT_URL` and the session
settings are already in the manifest with the production values.

## Database credentials

Aiven supplies PostgreSQL credentials **only** as a complete connection URI in
a single variable — separate host, port, username and password variables are
not supported. The manifest therefore names the variable `MEDIALINK_PG_URL`
directly:

```yaml
environment:
  MEDIALINK_DB_DRIVER: postgres
  MEDIALINK_PG_URL: postgres://postgres:postgres@postgres:5432/medialink?sslmode=require
```

Because the value points at the `postgres` service declared in the same file,
Aiven detects the integration and replaces the placeholder with the real
credentials of the created Aiven for PostgreSQL service. Media Link reads
`MEDIALINK_PG_URL` as its connection string.

If you would rather use the default variable name, set `DATABASE_URL` in the
Console instead and change the manifest to
`MEDIALINK_PG_URL: ${DATABASE_URL}` — but the value must still name the
`postgres` service for Aiven to wire the integration.

Aiven's PostgreSQL serves TLS, so `sslmode=require` is correct there. The
manifest also sets `MEDIALINK_PG_SSLMODE`, which overrides the `sslmode`
parameter of the URL:

| Variable | Default | Description |
|---|---|---|
| `MEDIALINK_PG_SSLMODE` | `require` | TLS mode for the connection |

Set it to `disable` when running this file locally against a Postgres without
TLS:

```bash
MEDIALINK_PG_SSLMODE=disable docker compose -f deploy/compose.aiven.yaml up -d
```

## Ports and domains

Aiven terminates TLS in front of the application: the public endpoint is
always HTTPS on port 443, and the container port is HTTP. Media Link listens
on 8080 (`EXPOSE 8080` in the app Dockerfile), which Aiven detects
automatically. Pocket ID listens on 1411.

Add a custom domain (`media.oonraid.com`) under the application's port
configuration to keep the current hostname.

The published host port is only relevant when running the file locally; it is
`8080` by default and can be moved with `AIVEN_HOST_PORT` if the local
`compose.yaml` stack already occupies 8080.

## Verification

- `docker compose -f deploy/compose.aiven.yaml config` — the four services and
  three named volumes resolve; no secret is baked into the manifest.
- After deploying: the application is **Running** in the Console, and
  `/healthz` returns `{"status":"ok"}` on the public endpoint.
- The PostgreSQL service shows the Media Link schema after the first start
  (migrations run on startup).

### Running it locally

The manifest also works against a local Docker daemon, which is the quickest
way to check it before deploying. `cloudflared` needs a real tunnel token, so
leave that service out:

```bash
cd deploy
MEDIALINK_PG_SSLMODE=disable \
AIVEN_HOST_PORT=18080 \
MEDIALINK_OIDC_CLIENT_ID=local \
MEDIALINK_OIDC_CLIENT_SECRET=local \
POCKETID_ENCRYPTION_KEY=$(openssl rand -hex 16) \
docker compose -f compose.aiven.yaml up -d postgres medialink pocketid
```

`MEDIALINK_OIDC_CLIENT_ID` and `MEDIALINK_OIDC_CLIENT_SECRET` are required
whenever the `oidc` strategy is enabled, which is the default here. The
PostgreSQL credentials are only placeholders — Aiven replaces them with the
real ones on deploy, so the local database uses `postgres`/`postgres`.
`AIVEN_HOST_PORT` moves the published host port off 8080, which the local
`compose.yaml` stack already occupies.

Check the result with `docker compose -f deploy/compose.aiven.yaml ps`; both
`medialink` and `pocketid` should report `healthy`. Tear down with
`docker compose -f deploy/compose.aiven.yaml down -v`.

Pocket ID encrypts its database with `POCKETID_ENCRYPTION_KEY`, and the key
cannot be changed afterwards. Starting it again with a different key fails
with `failed to decrypt data`; use the same key every time, or drop the
volume with `down -v` before starting fresh.

## Notes

- `cloudflared` reaches the Cloudflare edge over QUIC/TCP, not HTTP, so it has
  no public port in Aiven. It is only useful if you keep the tunnel in front
  of the application; drop it from the manifest if you use Aiven's public
  endpoint and custom domain instead.
- `medialink-data` and `pocketid-data` are named volumes for the local SQLite
  and Pocket ID databases. On Aiven the app uses PostgreSQL, so
  `medialink-data` stays empty; the Pocket ID volume holds its database.
