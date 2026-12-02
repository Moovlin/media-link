// Package config loads runtime configuration from environment variables.
// Every variable is prefixed with MEDIALINK_ so the app is easy to configure
// from a container, a compose file, or a cloud secret store.
package config

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is the fully validated runtime configuration.
type Config struct {
	Host string
	Port int

	DBDriver string
	DBDSN    string

	PGURL      string
	PGHost     string
	PGPort     string
	PGDatabase string
	PGUser     string
	PGPassword string
	PGSSLMode  string

	DBMaxOpenConns    int
	DBMaxIdleConns    int
	DBConnMaxLifetime time.Duration

	LogLevel  string
	LogFormat string

	MetadataFetchEnabled       bool
	MetadataFetchOnCreate      bool
	MetadataFetchOverwrite     bool
	MetadataFetchTimeout       time.Duration
	MetadataMaxBodyBytes       int64
	MetadataCacheTTL           time.Duration
	MetadataMaxConcurrency     int
	MetadataRateLimitPerMinute int

	NotifyEnabled    bool
	NotifyThreshold  int
	NotifyWebhookURL string
	NotifyCooldown   time.Duration
	NotifyCheckEvery time.Duration
	NotifyTimeout    time.Duration
	NotifyInboxTag   string

	FeedEnabled      bool
	FeedInterval     time.Duration
	FeedFetchTimeout time.Duration
	FeedMaxBodyBytes int64
	FeedMaxEntries   int
	FeedInboxTag     string

	// QueueMarkDone makes consuming a queue entry also set the item's
	// status to "done". It is off by default: the queue is about playback,
	// and the item's status is the user's own bookkeeping.
	QueueMarkDone bool

	AuthStrategies    []string
	TrustedProxies    []*net.IPNet
	ProxyHeaders      []string
	StatsPublic       bool
	UIBasePath        string // optional subpath (e.g. "/app") when served behind a proxy
	OIDCIssuer        string
	OIDCClientID      string
	OIDCClientSecret  string
	OIDCRedirectURL   string
	OIDCScopes        []string
	SessionCookieName string
	SessionDuration   time.Duration
	SessionSecure     bool
	SessionSameSite   string
}

// Load reads, defaults and validates configuration from the environment.
func Load() (*Config, error) {
	c := &Config{
		Host:                   envStr("HOST", "0.0.0.0"),
		DBDriver:               strings.ToLower(envStr("DB_DRIVER", "sqlite")),
		DBDSN:                  envStr("DB_DSN", "data/medialink.db"),
		PGURL:                  pgURL(),
		PGHost:                 envStr("PG_HOST", ""),
		PGPort:                 envStr("PG_PORT", ""),
		PGDatabase:             envStr("PG_DATABASE", ""),
		PGUser:                 envStr("PG_USER", ""),
		PGPassword:             envStr("PG_PASSWORD", ""),
		PGSSLMode:              envStr("PG_SSLMODE", "require"),
		LogLevel:               strings.ToLower(envStr("LOG_LEVEL", "info")),
		LogFormat:              strings.ToLower(envStr("LOG_FORMAT", "text")),
		StatsPublic:            envBool("STATS_PUBLIC", false),
		MetadataFetchEnabled:   envBool("METADATA_FETCH_ENABLED", true),
		MetadataFetchOnCreate:  envBool("METADATA_FETCH_ON_CREATE", false),
		MetadataFetchOverwrite: envBool("METADATA_FETCH_OVERWRITE", false),
		AuthStrategies:         envList("AUTH_STRATEGIES", []string{"token"}),
		ProxyHeaders:           envList("PROXY_USER_HEADERS", []string{"Remote-User", "X-Forwarded-User"}),
		UIBasePath:             envStr("UI_BASE_PATH", ""),
		OIDCIssuer:             envStr("OIDC_ISSUER", "https://auth.oonraid.com"),
		OIDCClientID:           envStr("OIDC_CLIENT_ID", ""),
		OIDCClientSecret:       envStr("OIDC_CLIENT_SECRET", ""),
		OIDCRedirectURL:        envStr("OIDC_REDIRECT_URL", "https://media.oonraid.com/auth/oidc/callback"),
		OIDCScopes:             envList("OIDC_SCOPES", []string{"openid", "profile", "email"}),
		SessionCookieName:      envStr("SESSION_COOKIE_NAME", "ml_session"),
		SessionDuration:        24 * time.Hour,
		SessionSecure:          envBool("SESSION_SECURE", true),
		SessionSameSite:        envStr("SESSION_SAMESITE", "lax"),
		NotifyEnabled:          envBool("NOTIFY_ENABLED", false),
		NotifyWebhookURL:       strings.TrimSpace(envStr("NOTIFY_WEBHOOK_URL", "")),
		NotifyInboxTag:         strings.ToLower(strings.TrimSpace(envStr("NOTIFY_TAG", "inbox"))),
		FeedEnabled:            envBool("FEED_ENABLED", false),
		FeedInboxTag:           strings.ToLower(strings.TrimSpace(envStr("FEED_INBOX_TAG", "inbox"))),
		QueueMarkDone:          envBool("QUEUE_MARK_DONE", false),
	}

	var err error
	if c.Port, err = envInt("PORT", 8080); err != nil {
		return nil, err
	}
	if c.DBMaxOpenConns, err = envInt("DB_MAX_OPEN_CONNS", 4); err != nil {
		return nil, err
	}
	if c.DBMaxIdleConns, err = envInt("DB_MAX_IDLE_CONNS", 2); err != nil {
		return nil, err
	}
	if c.DBConnMaxLifetime, err = envDuration("DB_CONN_MAX_LIFETIME", 30*time.Minute); err != nil {
		return nil, err
	}
	if c.MetadataFetchTimeout, err = envDuration("METADATA_FETCH_TIMEOUT", 5*time.Second); err != nil {
		return nil, err
	}
	if max, err := envInt64("METADATA_MAX_BODY_BYTES", 1<<20); err != nil {
		return nil, err
	} else {
		c.MetadataMaxBodyBytes = max
	}
	if c.MetadataCacheTTL, err = envDuration("METADATA_CACHE_TTL", 10*time.Minute); err != nil {
		return nil, err
	}
	if c.MetadataMaxConcurrency, err = envInt("METADATA_MAX_CONCURRENCY", 4); err != nil {
		return nil, err
	}
	if c.MetadataRateLimitPerMinute, err = envInt("METADATA_RATE_LIMIT_PER_MINUTE", 30); err != nil {
		return nil, err
	}
	if c.SessionDuration, err = envDuration("SESSION_DURATION", 24*time.Hour); err != nil {
		return nil, err
	}
	if c.NotifyThreshold, err = envInt("NOTIFY_THRESHOLD", 20); err != nil {
		return nil, err
	}
	if c.NotifyCooldown, err = envDuration("NOTIFY_COOLDOWN", time.Hour); err != nil {
		return nil, err
	}
	if c.NotifyCheckEvery, err = envDuration("NOTIFY_CHECK_INTERVAL", 5*time.Minute); err != nil {
		return nil, err
	}
	if c.NotifyTimeout, err = envDuration("NOTIFY_TIMEOUT", 10*time.Second); err != nil {
		return nil, err
	}
	if c.FeedInterval, err = envDuration("FEED_INTERVAL", 30*time.Minute); err != nil {
		return nil, err
	}
	if c.FeedFetchTimeout, err = envDuration("FEED_FETCH_TIMEOUT", 15*time.Second); err != nil {
		return nil, err
	}
	if c.FeedMaxBodyBytes, err = envInt64("FEED_MAX_BODY_BYTES", 4<<20); err != nil {
		return nil, err
	}
	if c.FeedMaxEntries, err = envInt("FEED_MAX_ENTRIES", 50); err != nil {
		return nil, err
	}

	for _, cidr := range envList("TRUSTED_PROXIES", nil) {
		_, network, err := net.ParseCIDR(cidr)
		if err != nil {
			return nil, fmt.Errorf("MEDIALINK_TRUSTED_PROXIES: invalid CIDR %q: %w", cidr, err)
		}
		c.TrustedProxies = append(c.TrustedProxies, network)
	}

	if err := c.validate(); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *Config) validate() error {
	var missing []string
	require := func(name, value string) {
		if strings.TrimSpace(value) == "" {
			missing = append(missing, "MEDIALINK_"+name)
		}
	}

	switch c.DBDriver {
	case "sqlite", "postgres":
	default:
		return fmt.Errorf("MEDIALINK_DB_DRIVER must be sqlite or postgres, got %q", c.DBDriver)
	}
	if c.DBDriver == "sqlite" {
		require("DB_DSN", c.DBDSN)
	}

	if c.DBDriver == "postgres" {
		value, err := c.PostgresDSN()
		if err != nil {
			return err
		}
		_ = value
		if strings.TrimSpace(c.PGURL) == "" {
			require("PG_HOST", c.PGHost)
			require("PG_DATABASE", c.PGDatabase)
			require("PG_USER", c.PGUser)
			require("PG_PASSWORD", c.PGPassword)
		}
	}

	if c.Port < 1 || c.Port > 65535 {
		return fmt.Errorf("MEDIALINK_PORT must be between 1 and 65535, got %d", c.Port)
	}
	if bp := strings.TrimSpace(c.UIBasePath); bp != "" {
		if strings.ContainsAny(bp, " ") || strings.Contains(bp, "://") || !strings.HasPrefix(bp, "/") {
			return fmt.Errorf("MEDIALINK_UI_BASE_PATH must be a simple path like /app, got %q", c.UIBasePath)
		}
	}
	if c.DBMaxOpenConns < 1 {
		return fmt.Errorf("MEDIALINK_DB_MAX_OPEN_CONNS must be at least 1")
	}
	if c.DBMaxIdleConns < 0 {
		return fmt.Errorf("MEDIALINK_DB_MAX_IDLE_CONNS cannot be negative")
	}
	if c.MetadataMaxBodyBytes < 1 {
		return fmt.Errorf("MEDIALINK_METADATA_MAX_BODY_BYTES must be at least 1")
	}
	if c.MetadataFetchTimeout <= 0 {
		return fmt.Errorf("MEDIALINK_METADATA_FETCH_TIMEOUT must be positive")
	}
	if c.MetadataCacheTTL <= 0 {
		return fmt.Errorf("MEDIALINK_METADATA_CACHE_TTL must be positive")
	}
	if c.MetadataMaxConcurrency < 1 {
		return fmt.Errorf("MEDIALINK_METADATA_MAX_CONCURRENCY must be at least 1")
	}
	if c.MetadataRateLimitPerMinute < 1 {
		return fmt.Errorf("MEDIALINK_METADATA_RATE_LIMIT_PER_MINUTE must be at least 1")
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		return fmt.Errorf("MEDIALINK_LOG_LEVEL must be debug, info, warn or error")
	}
	switch c.LogFormat {
	case "text", "json":
	default:
		return fmt.Errorf("MEDIALINK_LOG_FORMAT must be text or json")
	}

	knownStrategy := map[string]bool{"token": true, "proxy": true, "oidc": true}
	for _, s := range c.AuthStrategies {
		if !knownStrategy[strings.ToLower(strings.TrimSpace(s))] {
			return fmt.Errorf("MEDIALINK_AUTH_STRATEGIES contains unsupported strategy %q", s)
		}
	}
	if len(c.AuthStrategies) == 0 {
		return fmt.Errorf("MEDIALINK_AUTH_STRATEGIES must contain at least one strategy")
	}
	for _, s := range c.AuthStrategies {
		if strings.EqualFold(strings.TrimSpace(s), "proxy") && len(c.TrustedProxies) == 0 {
			return fmt.Errorf("MEDIALINK_TRUSTED_PROXIES must be set when proxy auth is enabled, otherwise headers could be spoofed")
		}
		if strings.EqualFold(strings.TrimSpace(s), "oidc") {
			require("OIDC_ISSUER", c.OIDCIssuer)
			require("OIDC_CLIENT_ID", c.OIDCClientID)
			require("OIDC_REDIRECT_URL", c.OIDCRedirectURL)
			require("OIDC_CLIENT_SECRET", c.OIDCClientSecret)
		}
	}

	if c.SessionDuration <= 0 {
		return fmt.Errorf("MEDIALINK_SESSION_DURATION must be positive")
	}
	if strings.TrimSpace(c.SessionCookieName) == "" {
		return fmt.Errorf("MEDIALINK_SESSION_COOKIE_NAME must not be empty")
	}
	switch strings.ToLower(strings.TrimSpace(c.SessionSameSite)) {
	case "lax", "strict", "none":
	default:
		return fmt.Errorf("MEDIALINK_SESSION_SAMESITE must be lax, strict or none")
	}
	if err := c.validateNotify(); err != nil {
		return err
	}
	if err := c.validateFeed(); err != nil {
		return err
	}
	if len(missing) > 0 {
		return fmt.Errorf("missing required configuration: %s", strings.Join(missing, ", "))
	}
	return nil
}

// validateNotify checks the notification options.
//
// The notification settings are only meaningful when notifications are
// switched on, so the rest is validated only then: a half-configured but
// disabled notification must not stop the app from starting.
func (c *Config) validateNotify() error {
	if !c.NotifyEnabled {
		return nil
	}
	if c.NotifyThreshold < 1 {
		return fmt.Errorf("MEDIALINK_NOTIFY_THRESHOLD must be at least 1")
	}
	if c.NotifyCooldown <= 0 {
		return fmt.Errorf("MEDIALINK_NOTIFY_COOLDOWN must be positive")
	}
	if c.NotifyCheckEvery <= 0 {
		return fmt.Errorf("MEDIALINK_NOTIFY_CHECK_INTERVAL must be positive")
	}
	if c.NotifyTimeout <= 0 {
		return fmt.Errorf("MEDIALINK_NOTIFY_TIMEOUT must be positive")
	}
	if strings.TrimSpace(c.NotifyInboxTag) == "" {
		return fmt.Errorf("MEDIALINK_NOTIFY_TAG must not be empty")
	}
	if strings.TrimSpace(c.NotifyWebhookURL) == "" {
		return fmt.Errorf("MEDIALINK_NOTIFY_WEBHOOK_URL must be set when notifications are enabled")
	}
	// The webhook URL is operator-supplied and may well point at a host on the
	// local network (a Home Assistant instance behind the same router), so
	// private addresses are allowed here. It still has to be a real http(s)
	// URL: a typo in the scheme would otherwise silently never deliver.
	parsed, err := url.Parse(strings.TrimSpace(c.NotifyWebhookURL))
	if err != nil {
		return fmt.Errorf("MEDIALINK_NOTIFY_WEBHOOK_URL is not a valid URL: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return fmt.Errorf("MEDIALINK_NOTIFY_WEBHOOK_URL must use http:// or https://")
	}
	if parsed.Hostname() == "" {
		return fmt.Errorf("MEDIALINK_NOTIFY_WEBHOOK_URL is missing a host")
	}
	return nil
}

// validateFeed checks the feed poller options.
//
// The feed settings are only meaningful when the poller is switched on, so
// the rest is validated only then: a half-configured but disabled feed must
// not stop the app from starting.
func (c *Config) validateFeed() error {
	if !c.FeedEnabled {
		return nil
	}
	if c.FeedInterval <= 0 {
		return fmt.Errorf("MEDIALINK_FEED_INTERVAL must be positive")
	}
	if c.FeedFetchTimeout <= 0 {
		return fmt.Errorf("MEDIALINK_FEED_FETCH_TIMEOUT must be positive")
	}
	if c.FeedMaxBodyBytes < 1 {
		return fmt.Errorf("MEDIALINK_FEED_MAX_BODY_BYTES must be at least 1")
	}
	if c.FeedMaxEntries < 1 {
		return fmt.Errorf("MEDIALINK_FEED_MAX_ENTRIES must be at least 1")
	}
	if strings.TrimSpace(c.FeedInboxTag) == "" {
		return fmt.Errorf("MEDIALINK_FEED_INBOX_TAG must not be empty")
	}
	return nil
}

// ListenAddr returns the address the HTTP server should bind.
func (c *Config) ListenAddr() string {
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

// HasNotifications reports whether the webhook notification channel is
// enabled. The notifier is only wired up when this is true.
func (c *Config) HasNotifications() bool {
	return c.NotifyEnabled
}

// HasFeeds reports whether the feed poller is enabled. The poller is only
// wired up when this is true.
func (c *Config) HasFeeds() bool {
	return c.FeedEnabled
}

// HasTokenAuth reports whether the token auth strategy is enabled. The web UI
// only shows its sign-in form when token auth is available; with proxy or OIDC
// auth the current principal is supplied by the server instead.
func (c *Config) HasTokenAuth() bool {
	for _, s := range c.AuthStrategies {
		if strings.EqualFold(strings.TrimSpace(s), "token") {
			return true
		}
	}
	return false
}

// HasOIDCAuth reports whether the OIDC strategy is enabled. The auth client
// and its HTTP routes are only wired up when this is true.
func (c *Config) HasOIDCAuth() bool {
	for _, s := range c.AuthStrategies {
		if strings.EqualFold(strings.TrimSpace(s), "oidc") {
			return true
		}
	}
	return false
}

// PostgresDSN builds the pgx connection string. MEDIALINK_PG_URL is used as
// the base when present; discrete variables override individual components.
func (c *Config) PostgresDSN() (string, error) {
	if strings.TrimSpace(c.PGURL) == "" {
		u := &url.URL{Scheme: "postgres"}
		if c.PGUser != "" {
			u.User = url.UserPassword(c.PGUser, c.PGPassword)
		}
		port := c.PGPort
		if port == "" {
			port = "5432"
		}
		u.Host = net.JoinHostPort(c.PGHost, port)
		u.Path = "/" + c.PGDatabase
		q := url.Values{}
		mode := c.PGSSLMode
		if mode == "" {
			mode = "require"
		}
		q.Set("sslmode", mode)
		u.RawQuery = q.Encode()
		return u.String(), nil
	}

	u, err := url.Parse(strings.TrimSpace(c.PGURL))
	if err != nil {
		return "", fmt.Errorf("MEDIALINK_PG_URL is not a valid URL: %w", err)
	}
	if u.Scheme != "postgres" && u.Scheme != "postgresql" {
		return "", fmt.Errorf("MEDIALINK_PG_URL must use postgres:// or postgresql://")
	}
	if u.Hostname() == "" {
		return "", fmt.Errorf("MEDIALINK_PG_URL is missing a host")
	}

	host := u.Hostname()
	if c.PGHost != "" {
		host = c.PGHost
	}
	port := u.Port()
	if port == "" {
		port = "5432"
	}
	if c.PGPort != "" {
		port = c.PGPort
	}
	u.Host = net.JoinHostPort(host, port)

	if c.PGUser != "" {
		password := c.PGPassword
		if password == "" && u.User != nil {
			password, _ = u.User.Password()
		}
		u.User = url.UserPassword(c.PGUser, password)
	} else if c.PGPassword != "" {
		username := "postgres"
		if u.User != nil {
			username = u.User.Username()
		}
		u.User = url.UserPassword(username, c.PGPassword)
	}

	if c.PGDatabase != "" {
		u.Path = "/" + c.PGDatabase
	}

	q := u.Query()
	if c.PGSSLMode != "" {
		q.Set("sslmode", c.PGSSLMode)
	} else if q.Get("sslmode") == "" {
		q.Set("sslmode", "require")
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// RedactDSN removes the password from a DSN so it is safe to log.
func RedactDSN(dsn string) string {
	u, err := url.Parse(dsn)
	if err != nil {
		return "<invalid dsn>"
	}
	if u.User != nil {
		if _, ok := u.User.Password(); ok {
			u.User = url.UserPassword(u.User.Username(), "***")
		}
	}
	return u.String()
}

// pgURL resolves the Postgres connection URL. MEDIALINK_PG_URL is explicit app
// config and always wins; DATABASE_URL is the fallback used by platforms that
// inject it for a bound PostgreSQL service (e.g. Aiven Runtime). An empty
// value counts as unset, matching the check in Load.
func pgURL() string {
	if v := envStr("PG_URL", ""); strings.TrimSpace(v) != "" {
		return v
	}
	return envRaw("DATABASE_URL")
}

// envRaw reads a non-prefixed environment variable. It exists for
// platform-injected convention variables such as DATABASE_URL; app config is
// read through the MEDIALINK_-prefixed helpers below.
func envRaw(name string) string {
	v, _ := os.LookupEnv(name)
	return v
}

func envStr(name, def string) string {
	if v, ok := os.LookupEnv("MEDIALINK_" + name); ok {
		return v
	}
	return def
}

func envBool(name string, def bool) bool {
	v, ok := os.LookupEnv("MEDIALINK_" + name)
	if !ok || strings.TrimSpace(v) == "" {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return def
	}
	return b
}

func envInt(name string, def int) (int, error) {
	v, ok := os.LookupEnv("MEDIALINK_" + name)
	if !ok || strings.TrimSpace(v) == "" {
		return def, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil {
		return 0, fmt.Errorf("MEDIALINK_%s must be an integer: %w", name, err)
	}
	return n, nil
}

func envInt64(name string, def int64) (int64, error) {
	v, ok := os.LookupEnv("MEDIALINK_" + name)
	if !ok || strings.TrimSpace(v) == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("MEDIALINK_%s must be an integer: %w", name, err)
	}
	return n, nil
}

func envDuration(name string, def time.Duration) (time.Duration, error) {
	v, ok := os.LookupEnv("MEDIALINK_" + name)
	if !ok || strings.TrimSpace(v) == "" {
		return def, nil
	}
	d, err := time.ParseDuration(strings.TrimSpace(v))
	if err != nil {
		return 0, fmt.Errorf("MEDIALINK_%s must be a duration: %w", name, err)
	}
	return d, nil
}

func envList(name string, def []string) []string {
	v, ok := os.LookupEnv("MEDIALINK_" + name)
	if !ok || strings.TrimSpace(v) == "" {
		return def
	}
	var out []string
	for _, part := range strings.Split(v, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}
