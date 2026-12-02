# Deploying on Aiven Runtime

Media Link runs unchanged on Aiven Runtime: the same image, the same binary and
the same `MEDIALINK_*` configuration. What changes is the platform underneath —
the container has no persistent disk, so the database must be a managed Postgres
service. This guide covers the manifest, the deploy flow, the environment
variables, the custom domain, and the handful of Aiven-specific gotchas.

The local Docker Compose stack is untouched by any of this; see
[Rollback and local parity](#rollback-and-local-parity) at the end.

## Overview

Aiven Runtime builds and runs containerised applications **from a Git
repository**. On each deploy it checks out the selected branch, builds the
repository's `Dockerfile`, and runs the resulting container inside the Aiven
project network — the same private network as the project's managed services
(PostgreSQL, Kafka, Redis, ...). Those services are reachable from the container
without exposing them to the internet, and Aiven terminates TLS at its edge, so
the application itself only ever speaks plain HTTP.

The important limitation: **an Aiven Runtime container gets no persistent
volume**. Anything written to the container filesystem — including `/data` —
disappears on every redeploy, restart and replacement. The default SQLite
database at `/data/medialink.db` is therefore not an option on Aiven; every
restart would silently start from an empty library. Postgres is mandatory here,
and `compose.aiven.yaml` says so explicitly rather than leaving the app to fall
back to SQLite.

## Prerequisites

| Requirement | Why |
|---|---|
| A GitHub account, with this repository pushed to GitHub | Aiven deploys **from** the Git repository; nothing is uploaded from a local machine |
| An Aiven project in the cloud/region you want | Runtime runs inside a project, next to its services |
| Permission `role:organization:admin` | Required to connect a GitHub account to the organisation |
| `project:services:write`, or `role:project:manager` / `role:project:admin` | Required to deploy the application |
| `project:integrations:write` | Required to create the service integration behind `depends_on` |
| `service:configuration:write` | Required to edit environment variables and ports |
| A registered Pocket ID (or other OIDC) client, if using OIDC sign-in | The client ID, secret and callback URL come from there |

A GitHub organisation account can only be connected by a **GitHub organisation
owner**; a personal account can be connected by the account itself.

## The manifest

`compose.aiven.yaml` is the Aiven manifest. It is a separate file from
`compose.yaml` for two reasons:

- Aiven's container-manifest scan recognises manifests by **filename**, and asks
  you to pick one during deploy. Keeping the Aiven-specific file under its own
  name means `docker compose` on a laptop still reads `compose.yaml` as before,
  and the Aiven file never gets pulled into a local run.
- `compose.yaml` is the wrong deployment for Aiven: it mounts the SQLite volume,
  and it ships the `pocketid` and `cloudflared` sidecars. Neither belongs on
  Aiven. Pocket ID stays your existing public `https://auth.oonraid.com`
  instance, and Aiven's edge replaces the Cloudflare Tunnel.

The manifest contains exactly two services:

```yaml
services:
  medialink:
    build: .
    ports:
      - "8080:8080"
    depends_on:
      - postgres
    environment:
      MEDIALINK_DB_DRIVER: postgres
      MEDIALINK_PG_URL: ${DATABASE_URL}
      MEDIALINK_PG_SSLMODE: require

  postgres:
    image: postgres:15
```

The application is built from the repository's `Dockerfile` — Aiven never
deploys a prebuilt image from a registry.

### The Dockerfile has to look like Aiven's examples

Aiven Runtime's builder is stricter than BuildKit. It rejected this project's
Dockerfile with:

```
Error: reading multiple stages: stage 1 requires a FROM instruction ("")
```

The file is now shaped to match the Containerfiles in Aiven's own working
Runtime examples (`aiven-runtime-temporal`, `aiven-runtime-metabase`,
`aiven-runtime-streamlit`):

| Rule | Why |
|---|---|
| The first `FROM` comes immediately after the leading comments, with **no blank line** in between | Every Aiven example has zero blank lines before the first `FROM`; a blank line there makes the first stage parse as empty |
| No `# syntax=docker/dockerfile:1` directive | The directive pins a frontend image the builder cannot pull, which also leaves the first stage empty. Nothing in this file needs it — the multi-stage build, `COPY --from`, `COPY --chown` and the global `ARG` all work with the classic frontend |
| Every base image is pulled from **docker.io** | Aiven's builder does not resolve `gcr.io`. The final stage used to be `gcr.io/distroless/static-debian12:nonroot`; it is now `alpine:3.20` with an explicit nonroot user |
| No `VOLUME` instruction | Aiven gives the container no persistent filesystem, so the instruction only confuses the scanner |
| `build: .` in the compose file, with **no `build.args`** | Aiven's compose documentation never mentions `build.args`, and none of Aiven's examples use one. `build: .` resolves to `context: .` plus `dockerfile: Dockerfile`, which is exactly what Aiven's own examples produce |

The `alpine` final stage keeps the same guarantees the distroless image had:
CA certificates are installed (outbound HTTPS for OIDC discovery and metadata
fetch works), the process runs as UID 65532, and `/data` is owned by that UID.

> If a build ever fails with `stage 1 requires a FROM instruction ("")`, diff
> the header of the Dockerfile against the rules above before looking anywhere
> else — that error means the first stage did not parse, not that the base
> image is missing.
>
> Aiven also recognises `Dockerfile.*` and `*.dockerfile` as Containerfiles, so
> keep exactly one Dockerfile in the repository — a leftover probe file would
> give the scanner a second candidate to choose from.

### The `postgres` service is a declaration

Aiven does not run the `postgres` service as a container. The `image:` name is a
**declaration**: Aiven recognises the Postgres image, creates (or connects) a
managed Aiven for PostgreSQL service, and injects its connection string into the
application as `DATABASE_URL`. The `depends_on: [postgres]` entry is what creates
that integration — remove it and the `DATABASE_URL` variable never appears.

Aiven ignores the requested version and provisions the latest stable release
available in the project; the version can be changed afterwards from the service
page in the console. Nothing in Media Link depends on a particular Postgres
major version — the embedded migrations use portable SQL.

## Database URL handling

The application reads its connection string from `MEDIALINK_PG_URL`. When that
variable is unset (or empty), the code falls back to the platform-standard
`DATABASE_URL`; the precedence lives in `pgURL()` in
`internal/config/config.go` and is:

1. `MEDIALINK_PG_URL`, when set to a non-empty value — explicit app config
   always wins.
2. `DATABASE_URL`, the conventional variable a platform injects for a bound
   PostgreSQL service. Aiven sets this because of the `depends_on` edge.

An empty value counts as unset, so leaving `MEDIALINK_PG_URL=` blank is the same
as omitting it. The manifest maps `${DATABASE_URL}` into `MEDIALINK_PG_URL`, and
the fallback covers the case where the substitution has not happened yet.

`MEDIALINK_PG_SSLMODE=require` is set in the manifest. In pgx, `require`
encrypts the connection but does **not** verify the server certificate chain.
That is acceptable here: the connection stays inside Aiven's project network and
never crosses the public internet. If you point the app at an external database
instead, switch to `verify-full` with the provider's CA, or keep the connection
inside the project.

## Deploying

### Console flow

1. Aiven Console → your project → **Runtime** → **Deploy application**.
2. Select an account, or **Connect GitHub account**. Install the Aiven Platform
   app on GitHub, choose the account and repository, and approve. For an
   organisation account, a GitHub organisation owner must approve the install.
3. Select **Account**, **Repository** and **Branch**.
4. Click **Next**, select `compose.aiven.yaml` as the manifest and click
   **Scan**. Aiven detects both the application and the Postgres service.
5. Optionally adjust the application name, the port (it must be **8080**) or a
   custom domain through the edit control, and optionally choose the Postgres
   service plan and cloud.
6. Click **Deploy**.

Set the environment variables described in the next section either before the
first deploy or afterwards, then click **Deploy** again to restart the
application with them.

> **Aiven does not deploy on `git push`.** Pushing to the connected branch
> changes nothing on its own — the running application keeps the commit it was
> last deployed from. After every push you must open the application and choose
> **Actions → Deploy latest commit**. This is the single most common surprise
> when moving a Compose project to Runtime.

### CLI alternative

The same deploy can be driven from the `avn` CLI, though the console is less
error-prone for a first deployment:

```bash
avn service create myapp -t application --plan startup-50-1024 --cloud <cloud> \
  --user-config-json @app.json
avn service application container-manifest scan ...
```

The CLI path needs identifiers that the console fills in for you:
`organization-id`, `vcs-integration-id`, `remote-repository-id` and
`--commit-sha`. Obtain them from the CLI's own listing commands or from the
console before running the create; a wrong or missing one fails the deploy.

## Environment variables

Runtime → **Environment variables** → **Edit**. Mark every credential as
**Secret** so it is masked in the console and in build logs.

| Variable | Required | Notes |
|---|---|---|
| `MEDIALINK_OIDC_CLIENT_ID` | yes, if using OIDC | Client ID from Pocket ID |
| `MEDIALINK_OIDC_CLIENT_SECRET` | yes, if using OIDC | Mark **Secret** |
| `MEDIALINK_OIDC_REDIRECT_URL` | yes, if using OIDC | Must exactly match the public hostname + `/auth/oidc/callback` |
| `MEDIALINK_OIDC_ISSUER` | no | Defaults to `https://auth.oonraid.com` in the manifest |
| `MEDIALINK_AUTH_STRATEGIES` | no | Defaults to `token,oidc` in the manifest; adding `proxy` requires `MEDIALINK_TRUSTED_PROXIES` or startup fails |
| `MEDIALINK_TRUSTED_PROXIES` | only with `proxy` | CIDR allowlist; the Aiven ranges are not published — ask Aiven support |
| `MEDIALINK_NOTIFY_ENABLED` | no | Must be `true` for the inbox webhook to fire |
| `MEDIALINK_NOTIFY_WEBHOOK_URL` | no | Enables the inbox webhook; treated as trusted config |
| `MEDIALINK_NOTIFY_THRESHOLD` | no | Default `20` |
| `MEDIALINK_FEED_ENABLED` | no | Default `false`; set `true` to start the feed poller |
| `MEDIALINK_STATS_PUBLIC` | no | Default `false`; leave it closed |
| `MEDIALINK_LOG_LEVEL` | no | `info` by default; the manifest logs JSON |
| `MEDIALINK_DB_DRIVER` | no | Fixed to `postgres` in the manifest; do not change it |
| `MEDIALINK_PG_URL` | no | Leave unset; `DATABASE_URL` is used. If set, it overrides `DATABASE_URL` |
| `MEDIALINK_DB_DSN` | no | Must stay empty: the SQLite DSN is meaningless with the Postgres driver |

### Database variables are not yours to set

`DATABASE_URL` is injected by Aiven when the Postgres integration is created.
Do **not** add it to the environment variables by hand — a hand-written value
shadows the managed one and breaks the rotation and failover that Aiven handles
for you. `MEDIALINK_PG_URL` is the override for the rare case where the
application must use a different database than the integrated service; leave it
unset for a normal deployment.

### The container listens on `MEDIALINK_PORT`

The binary reads `MEDIALINK_PORT` (default `8080`) and nothing else for its
listener. The plain `PORT` variable is **not** read by the binary; changing
`PORT` in the console does not move the listener, and a mismatch between the
declared port and `MEDIALINK_PORT` produces a container that starts cleanly and
answers nothing. Keep both at `8080`.

Note that `compose.yaml` maps `${PORT:-8080}:8080` — that is Docker's host-port
mapping, not application configuration, and it does not carry over to Aiven.

### TLS terminates at the edge

Aiven terminates HTTPS at its edge and forwards plain HTTP to the container
port. The application therefore sees an HTTP request even though the browser
used HTTPS, and `MEDIALINK_SESSION_SECURE=true` is correct: it marks the
`ml_session` cookie `Secure`, which is exactly what the browser needs. Do not
set it to `false` to "match" the plain-HTTP hop inside the cluster.

## Custom domain

The default hostname is a `*.aiven.app` address. To serve Media Link at
`media.oonraid.com`:

1. Runtime → **Connection information** → **Edit** → **Add port and custom
   domain**. Keep the port at `8080` and enter `media.oonraid.com`.
2. At your DNS provider, point a `CNAME` for `media.oonraid.com` at the Aiven
   hostname shown on that page. Most providers do not allow a `CNAME` at the
   zone apex; the `media` label is a normal subdomain and works.

A Cloudflare Tunnel is **not** needed here and would be counterproductive. Aiven
already publishes the app over HTTPS at its edge; adding `cloudflared` would put
a third TLS termination and an extra network hop in front of a service that is
already reachable, and it would require running a sidecar the Aiven manifest
deliberately omits.

If the public hostname changes, two things must change with it, or the OIDC
login breaks:

- `MEDIALINK_OIDC_REDIRECT_URL` in Runtime (e.g.
  `https://media.oonraid.com/auth/oidc/callback`).
- The same callback URI registered on the Pocket ID client.

The values must match exactly — scheme, host, path, no trailing slash. The
provider rejects a redirect URI that was not registered, and the callback fails
before any session exists.

## Migrations

The embedded migrations are applied automatically at startup: `serve` opens the
store through `internal/store/opener`, which runs `store.Migrate` for the
configured dialect before the HTTP server starts. There is no separate migration
step on Aiven, and no pre-deploy hook to hang one on.

With one replica there is no concurrency, so the startup migration is enough.
Do not rely on it with several replicas starting at once — two concurrent
startups can race on the same migration table. Keep the replica count at one
(next section) until the migrations are made concurrency-safe.

## Scaling constraints

**Keep the replica count at 1.** The application is not horizontally scalable in
its current form:

- The feed poller runs as an in-process goroutine. Two replicas poll the same
  subscriptions twice as often and race on the dedupe check, producing duplicate
  items.
- The inbox notifier is also in-process with no distributed lock. Two replicas
  fire the same webhook twice, and the cooldown is per process, so it does not
  suppress the second copy.
- SQLite pins the database to a single connection; switching to Postgres removes
  that specific limit but not the two above.

Scaling out needs a shared lock (or an elected leader) for the background
workers before it is safe. Until then, one replica with a managed Postgres
service is the supported shape.

## Verification

Health endpoints need no credentials:

```bash
curl -fsS https://<your-host>/healthz   # -> {"status":"ok"}
curl -fsS https://<your-host>/readyz    # -> {"status":"ready"}
curl -fsS https://<your-host>/version
```

`/version` also tells you which store the process actually opened:

```json
{
  "version": "dev",
  "database": "postgres",
  "auth_strategies": ["token", "oidc"],
  "metadata_fetch": true,
  "ui_base_path": ""
}
```

If `database` says `sqlite`, stop and fix the configuration before adding data —
the next redeploy will discard it.

`/healthz`, `/readyz` and `/version` are unauthenticated. Every `/api/v1/*`
route needs either `Authorization: Bearer ml_...` or a valid OIDC session
cookie, so unauthenticated API calls return `401` by design.

### Creating the first API token

`medialink token create` opens the same store as `serve`, using the same
`MEDIALINK_*` configuration, so it works against the Aiven database from any
host that can reach it:

```bash
make build

MEDIALINK_DB_DRIVER=postgres \
MEDIALINK_PG_URL='postgres://avnadmin:<password>@<host>:<port>/defaultdb?sslmode=require' \
./bin/medialink token create --name aiven-laptop
```

Use the `DATABASE_URL` value from the Postgres service page (or from Runtime's
environment variables). The command prints the raw `ml_...` token once, plus its
ID and name; only the hash is stored. Running it also applies any pending
migrations, which is harmless because `serve` would do the same.

Two practical caveats:

- The Aiven Postgres service must be reachable from where you run the command.
  If its public endpoint is disabled, the command cannot connect from a laptop;
  run it from a host inside the project network instead.
- Runtime does not give you an interactive shell in the running container, so
  `docker compose exec` style token creation is not available on Aiven.

The quicker alternative for a browser user is to skip tokens entirely: with
`oidc` in `MEDIALINK_AUTH_STRATEGIES`, sign in through Pocket ID and use the
session cookie. API tokens remain useful for `curl` and scripts.

## Troubleshooting

- **App starts but `/readyz` returns `503`** (`"The database is unavailable"`) —
  the Postgres integration did not attach, or the service is still provisioning.
  Confirm the `depends_on` entry is present and wait for the service to report
  `RUNNING`.
- **Startup fails with `MEDIALINK_TRUSTED_PROXIES must be set when proxy auth is
  enabled, otherwise headers could be spoofed`** — remove `proxy` from
  `MEDIALINK_AUTH_STRATEGIES`, or set the trusted CIDRs. The Aiven ranges are not
  published; obtain them from Aiven support if proxy auth is genuinely needed.
  Normal Aiven deployments use `token,oidc` and never hit this.
- **Startup fails with `missing required configuration: MEDIALINK_OIDC_CLIENT_SECRET`**
  — the secret was not set in Runtime, or was set on a different application.
  Add it, mark it Secret, and redeploy.
- **OIDC callback fails** — `MEDIALINK_OIDC_REDIRECT_URL` does not match the
  public hostname, or the same URI is not registered on the Pocket ID client.
  Both must be identical, including the scheme.
- **Data disappeared after a redeploy** — the app ran on SQLite. Check
  `MEDIALINK_DB_DRIVER=postgres` and that `DATABASE_URL` was injected; remember
  that the Dockerfile defaults to `sqlite`, so the manifest's override has to
  survive any edit. `/version` shows the driver the process opened.
- **Build log shows a missing or wrong manifest** — Aiven scanned the wrong
  compose file. Select `compose.aiven.yaml` explicitly in the scan step; the
  repository's `compose.yaml` is not a valid Aiven deployment.
- **The new commit is not live** — Aiven does not build on push. Use **Actions →
  Deploy latest commit**.

## Rollback and local parity

Nothing about the Aiven deployment changes the self-hosted stack; the
`compose.aiven.yaml` manifest is additive. All of these still work as before:

| File | Purpose |
|---|---|
| `compose.yaml` | Default local deployment: SQLite in the `medialink-data` volume |
| `compose.postgres.yaml` | Opt-in override that adds a local Postgres service |
| `compose.pg.full.yaml` | Everything in one file: app, Postgres, Pocket ID, cloudflared |
| `compose.dev.yaml` | Dev-only live-rebuild watcher |

To leave Aiven, point `media.oonraid.com` back at the Cloudflare Tunnel (or
wherever it was), restore a `pg_dump` into a local Postgres or copy the SQLite
database, and bring the local stack up with `docker compose up -d --build`. The
database schema is the same in both directions, so a `pg_dump` from the Aiven
service restores into the local `compose.pg.full.yaml` Postgres without
conversion.
