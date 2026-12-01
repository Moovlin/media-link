# internal/config

Loads runtime configuration exclusively from `MEDIALINK_`-prefixed environment
variables. `Load()` applies defaults, parses typed values and calls `validate()`.

- `Config` — host/port, DB driver/DSN, Postgres vars and pool limits, logging,
  metadata-fetch settings, auth strategies, trusted-proxy CIDRs, proxy headers,
  stats-public flag and `UIBasePath`. Also the webhook-notification settings
  (`NOTIFY_*`) and the feed subscriptions (`FEED_*`: enabled, interval, fetch
  timeout, body cap, max entries, inbox tag).
- `PostgresDSN()` — builds the pgx URL. `MEDIALINK_PG_URL` is the base when set;
  discrete `PG_*` vars override individual components (host, port, database,
  user, password, sslmode) while preserving extra query params. Escapes special
  characters via `url.URL` and defaults to `sslmode=require`.
- `RedactDSN()` — strips the password before logging.
- `ListenAddr()`, `HasTokenAuth()`, `HasNotifications()`, `HasFeeds()` — helpers
  used by the server, pollers and UI.
- `validate()` — checks driver, required keys (fail-fast naming only the missing
  env names, never values), port range, pool sizes, log values, auth strategies,
  and that `TRUSTED_PROXIES` is set when proxy auth is enabled.
  `validateNotify()` and `validateFeed()` only check their own settings when the
  matching feature is enabled, so a half-configured but disabled feature cannot
  stop startup.
- Small `envStr`/`envBool`/`envInt`/`envInt64`/`envDuration`/`envList` helpers.
- `config_test.go` — DSN assembly/override, missing-var and SQLite-vs-Postgres
  validation cases.

Every new setting must be read here (with a `MEDIALINK_` prefix) and documented
in the root README.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
