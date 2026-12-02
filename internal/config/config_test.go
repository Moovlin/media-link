package config

import (
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func clearPGEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{
		"PG_URL", "PG_HOST", "PG_PORT", "PG_DATABASE", "PG_USER", "PG_PASSWORD", "PG_SSLMODE",
	} {
		t.Setenv("MEDIALINK_"+name, "")
	}
}

func TestPostgresDSNFromDiscreteVars(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_DB_DRIVER", "postgres")
	t.Setenv("MEDIALINK_PG_HOST", "db.example.com")
	t.Setenv("MEDIALINK_PG_DATABASE", "media")
	t.Setenv("MEDIALINK_PG_USER", "media@p@ss")
	t.Setenv("MEDIALINK_PG_PASSWORD", "p@ss/word?x")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	dsn, err := cfg.PostgresDSN()
	if err != nil {
		t.Fatalf("PostgresDSN: %v", err)
	}
	if !strings.Contains(dsn, "db.example.com:5432/media") {
		t.Fatalf("DSN = %s", dsn)
	}
	if !strings.Contains(dsn, "sslmode=require") {
		t.Fatalf("default sslmode missing: %s", dsn)
	}
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	password, ok := parsed.User.Password()
	if !ok || password != "p@ss/word?x" {
		t.Fatalf("password round-trip failed: %q %v", password, ok)
	}
	if strings.Contains(RedactDSN(dsn), "p@ss") {
		t.Fatal("RedactDSN leaked password")
	}
}

func TestPostgresDSNUrlWithOverrides(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_DB_DRIVER", "postgres")
	t.Setenv("MEDIALINK_PG_URL", "postgresql://old:oldpass@old.example:6543/olddb?sslmode=disable&application_name=ml")
	t.Setenv("MEDIALINK_PG_USER", "newuser")
	t.Setenv("MEDIALINK_PG_PASSWORD", "newpass")
	t.Setenv("MEDIALINK_PG_SSLMODE", "verify-full")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	dsn, err := cfg.PostgresDSN()
	if err != nil {
		t.Fatalf("PostgresDSN: %v", err)
	}
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	if parsed.User.Username() != "newuser" || parsed.Hostname() != "old.example" || parsed.Port() != "6543" {
		t.Fatalf("override result = %s", dsn)
	}
	if parsed.Path != "/olddb" || parsed.Query().Get("sslmode") != "verify-full" || parsed.Query().Get("application_name") != "ml" {
		t.Fatalf("URL fields lost: %s", dsn)
	}
}

func TestPostgresDoesNotRequireSQLiteDSN(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_DB_DRIVER", "postgres")
	t.Setenv("MEDIALINK_DB_DSN", "")
	t.Setenv("MEDIALINK_PG_HOST", "db.example.com")
	t.Setenv("MEDIALINK_PG_DATABASE", "media")
	t.Setenv("MEDIALINK_PG_USER", "media")
	t.Setenv("MEDIALINK_PG_PASSWORD", "secret")

	if _, err := Load(); err != nil {
		t.Fatalf("Load with empty DB_DSN: %v", err)
	}
}

func TestMissingPostgresVarsFailFast(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_DB_DRIVER", "postgres")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "PG_HOST") {
		t.Fatalf("expected missing PG_HOST error, got %v", err)
	}
}

func TestOIDCConfigDefaultsAndValidation(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_AUTH_STRATEGIES", "token,oidc")
	t.Setenv("MEDIALINK_OIDC_CLIENT_ID", "media-link")
	t.Setenv("MEDIALINK_OIDC_CLIENT_SECRET", "s3cret")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.HasOIDCAuth() {
		t.Fatal("HasOIDCAuth should be true when oidc is enabled")
	}
	if cfg.OIDCIssuer != "https://auth.oonraid.com" || cfg.OIDCRedirectURL != "https://media.oonraid.com/auth/oidc/callback" {
		t.Fatalf("unexpected issuer/redirect defaults: %q %q", cfg.OIDCIssuer, cfg.OIDCRedirectURL)
	}
	if strings.Join(cfg.OIDCScopes, ",") != "openid,profile,email" {
		t.Fatalf("scopes = %#v", cfg.OIDCScopes)
	}
	if cfg.SessionCookieName != "ml_session" || cfg.SessionDuration != 24*time.Hour || !cfg.SessionSecure || cfg.SessionSameSite != "lax" {
		t.Fatalf("session defaults = %q %v %v %q", cfg.SessionCookieName, cfg.SessionDuration, cfg.SessionSecure, cfg.SessionSameSite)
	}
}

func TestOIDCRequiresClientCredentials(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_AUTH_STRATEGIES", "oidc")
	t.Setenv("MEDIALINK_OIDC_CLIENT_ID", "")
	t.Setenv("MEDIALINK_OIDC_CLIENT_SECRET", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "OIDC_CLIENT_ID") {
		t.Fatalf("expected OIDC_CLIENT_ID error, got %v", err)
	}

	t.Setenv("MEDIALINK_OIDC_CLIENT_ID", "media-link")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "OIDC_CLIENT_SECRET") {
		t.Fatalf("expected OIDC_CLIENT_SECRET error, got %v", err)
	}
}

func TestSessionSettingValidation(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_SESSION_DURATION", "0")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SESSION_DURATION") {
		t.Fatalf("expected SESSION_DURATION error, got %v", err)
	}
	t.Setenv("MEDIALINK_SESSION_DURATION", "1h")
	t.Setenv("MEDIALINK_SESSION_SAMESITE", "sometimes")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SESSION_SAMESITE") {
		t.Fatalf("expected SESSION_SAMESITE error, got %v", err)
	}
	t.Setenv("MEDIALINK_SESSION_SAMESITE", "strict")
	t.Setenv("MEDIALINK_SESSION_COOKIE_NAME", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SESSION_COOKIE_NAME") {
		t.Fatalf("expected SESSION_COOKIE_NAME error, got %v", err)
	}
}

// clearNotifyEnv truly unsets every notification variable and restores it
// afterwards.
//
// An empty value is not equivalent to an unset one here: envStr returns the
// empty string verbatim, so MEDIALINK_NOTIFY_TAG="" would override its "inbox"
// default rather than fall back to it. Unsetting is the only way to observe the
// real defaults and keeps each test independent of the surrounding shell.
func clearNotifyEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{
		"NOTIFY_ENABLED", "NOTIFY_THRESHOLD", "NOTIFY_WEBHOOK_URL",
		"NOTIFY_COOLDOWN", "NOTIFY_CHECK_INTERVAL", "NOTIFY_TIMEOUT", "NOTIFY_TAG",
	} {
		key := "MEDIALINK_" + name
		previous, had := os.LookupEnv(key)
		if err := os.Unsetenv(key); err != nil {
			t.Fatalf("unset %s: %v", key, err)
		}
		t.Cleanup(func() {
			if had {
				_ = os.Setenv(key, previous)
			} else {
				_ = os.Unsetenv(key)
			}
		})
	}
}

const validNotifyWebhook = "http://homeassistant.local:8123/api/webhook/abc123"

func TestNotifyDefaults(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.NotifyEnabled {
		t.Fatal("NotifyEnabled should default to false")
	}
	if cfg.HasNotifications() {
		t.Fatal("HasNotifications should be false by default")
	}
	if cfg.NotifyThreshold != 20 {
		t.Fatalf("NotifyThreshold = %d, want 20", cfg.NotifyThreshold)
	}
	if cfg.NotifyWebhookURL != "" {
		t.Fatalf("NotifyWebhookURL = %q, want empty", cfg.NotifyWebhookURL)
	}
	if cfg.NotifyCooldown != time.Hour {
		t.Fatalf("NotifyCooldown = %v, want 1h", cfg.NotifyCooldown)
	}
	if cfg.NotifyCheckEvery != 5*time.Minute {
		t.Fatalf("NotifyCheckEvery = %v, want 5m", cfg.NotifyCheckEvery)
	}
	if cfg.NotifyTimeout != 10*time.Second {
		t.Fatalf("NotifyTimeout = %v, want 10s", cfg.NotifyTimeout)
	}
	if cfg.NotifyInboxTag != "inbox" {
		t.Fatalf("NotifyInboxTag = %q, want inbox", cfg.NotifyInboxTag)
	}
}

func TestNotifyEnabledWithValidWebhook(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
	t.Setenv("MEDIALINK_NOTIFY_THRESHOLD", "5")
	t.Setenv("MEDIALINK_NOTIFY_COOLDOWN", "30m")
	t.Setenv("MEDIALINK_NOTIFY_CHECK_INTERVAL", "1m")
	t.Setenv("MEDIALINK_NOTIFY_TIMEOUT", "3s")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.NotifyEnabled || !cfg.HasNotifications() {
		t.Fatal("notifications should be enabled")
	}
	if cfg.NotifyWebhookURL != validNotifyWebhook {
		t.Fatalf("NotifyWebhookURL = %q, want %q", cfg.NotifyWebhookURL, validNotifyWebhook)
	}
	if cfg.NotifyThreshold != 5 {
		t.Fatalf("NotifyThreshold = %d, want 5", cfg.NotifyThreshold)
	}
	if cfg.NotifyCooldown != 30*time.Minute {
		t.Fatalf("NotifyCooldown = %v, want 30m", cfg.NotifyCooldown)
	}
	if cfg.NotifyCheckEvery != time.Minute {
		t.Fatalf("NotifyCheckEvery = %v, want 1m", cfg.NotifyCheckEvery)
	}
	if cfg.NotifyTimeout != 3*time.Second {
		t.Fatalf("NotifyTimeout = %v, want 3s", cfg.NotifyTimeout)
	}
}

func TestNotifyTagLowercasedAndTrimmed(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
	t.Setenv("MEDIALINK_NOTIFY_TAG", "  InBox  ")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.NotifyInboxTag != "inbox" {
		t.Fatalf("NotifyInboxTag = %q, want inbox", cfg.NotifyInboxTag)
	}
}

func TestNotifyEnabledRequiresWebhookURL(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_WEBHOOK_URL") {
		t.Fatalf("expected MEDIALINK_NOTIFY_WEBHOOK_URL error, got %v", err)
	}
}

func TestNotifyRejectsNonHTTPScheme(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", "ftp://example.com/x")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_WEBHOOK_URL") {
		t.Fatalf("expected MEDIALINK_NOTIFY_WEBHOOK_URL scheme error, got %v", err)
	}
}

func TestNotifyRejectsBadThreshold(t *testing.T) {
	for _, value := range []string{"0", "-3"} {
		t.Run(value, func(t *testing.T) {
			clearPGEnv(t)
			clearNotifyEnv(t)
			t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
			t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
			t.Setenv("MEDIALINK_NOTIFY_THRESHOLD", value)

			if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_THRESHOLD") {
				t.Fatalf("expected MEDIALINK_NOTIFY_THRESHOLD error, got %v", err)
			}
		})
	}
}

func TestNotifyRejectsZeroCooldown(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
	t.Setenv("MEDIALINK_NOTIFY_COOLDOWN", "0s")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_COOLDOWN") {
		t.Fatalf("expected MEDIALINK_NOTIFY_COOLDOWN error, got %v", err)
	}
}

func TestNotifyRejectsZeroCheckInterval(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
	t.Setenv("MEDIALINK_NOTIFY_CHECK_INTERVAL", "0s")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_CHECK_INTERVAL") {
		t.Fatalf("expected MEDIALINK_NOTIFY_CHECK_INTERVAL error, got %v", err)
	}
}

func TestNotifyRejectsZeroTimeout(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
	t.Setenv("MEDIALINK_NOTIFY_TIMEOUT", "0s")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_TIMEOUT") {
		t.Fatalf("expected MEDIALINK_NOTIFY_TIMEOUT error, got %v", err)
	}
}

func TestNotifyRejectsEmptyTag(t *testing.T) {
	clearPGEnv(t)
	clearNotifyEnv(t)
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "true")
	t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", validNotifyWebhook)
	t.Setenv("MEDIALINK_NOTIFY_TAG", "   ")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_NOTIFY_TAG") {
		t.Fatalf("expected MEDIALINK_NOTIFY_TAG error, got %v", err)
	}
}

// TestNotifyDisabledSkipsValidation pins the contract that a half-configured
// but switched-off notification must not stop the app from starting.
func TestNotifyDisabledSkipsValidation(t *testing.T) {
	for _, enabled := range []string{"false", ""} {
		t.Run("enabled="+enabled, func(t *testing.T) {
			clearPGEnv(t)
			clearNotifyEnv(t)
			t.Setenv("MEDIALINK_NOTIFY_ENABLED", enabled)
			t.Setenv("MEDIALINK_NOTIFY_WEBHOOK_URL", "this is not a url")
			t.Setenv("MEDIALINK_NOTIFY_THRESHOLD", "0")
			t.Setenv("MEDIALINK_NOTIFY_COOLDOWN", "0s")

			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load with notifications disabled must succeed, got %v", err)
			}
			if cfg.HasNotifications() {
				t.Fatal("HasNotifications should be false")
			}
		})
	}
}

// clearFeedEnv truly unsets every feed variable and restores it afterwards.
//
// It mirrors clearNotifyEnv: an empty value is not equivalent to an unset one
// for MEDIALINK_FEED_INBOX_TAG, since envStr returns the empty string verbatim
// rather than falling back to the "inbox" default.
func clearFeedEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{
		"FEED_ENABLED", "FEED_INTERVAL", "FEED_FETCH_TIMEOUT",
		"FEED_MAX_BODY_BYTES", "FEED_MAX_ENTRIES", "FEED_INBOX_TAG",
	} {
		key := "MEDIALINK_" + name
		previous, had := os.LookupEnv(key)
		if err := os.Unsetenv(key); err != nil {
			t.Fatalf("unset %s: %v", key, err)
		}
		t.Cleanup(func() {
			if had {
				_ = os.Setenv(key, previous)
			} else {
				_ = os.Unsetenv(key)
			}
		})
	}
}

func TestFeedDefaults(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.FeedEnabled {
		t.Fatal("FeedEnabled should default to false")
	}
	if cfg.HasFeeds() {
		t.Fatal("HasFeeds should be false by default")
	}
	if cfg.FeedInterval != 30*time.Minute {
		t.Fatalf("FeedInterval = %v, want 30m", cfg.FeedInterval)
	}
	if cfg.FeedFetchTimeout != 15*time.Second {
		t.Fatalf("FeedFetchTimeout = %v, want 15s", cfg.FeedFetchTimeout)
	}
	if cfg.FeedMaxBodyBytes != 4<<20 {
		t.Fatalf("FeedMaxBodyBytes = %d, want %d", cfg.FeedMaxBodyBytes, 4<<20)
	}
	if cfg.FeedMaxEntries != 50 {
		t.Fatalf("FeedMaxEntries = %d, want 50", cfg.FeedMaxEntries)
	}
	if cfg.FeedInboxTag != "inbox" {
		t.Fatalf("FeedInboxTag = %q, want inbox", cfg.FeedInboxTag)
	}
}

func TestFeedEnabled(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)
	t.Setenv("MEDIALINK_FEED_ENABLED", "true")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.FeedEnabled || !cfg.HasFeeds() {
		t.Fatal("the feed poller should be enabled")
	}
}

func TestFeedRejectsZeroInterval(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)
	t.Setenv("MEDIALINK_FEED_ENABLED", "true")
	t.Setenv("MEDIALINK_FEED_INTERVAL", "0s")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_FEED_INTERVAL") {
		t.Fatalf("expected MEDIALINK_FEED_INTERVAL error, got %v", err)
	}
}

func TestFeedRejectsZeroFetchTimeout(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)
	t.Setenv("MEDIALINK_FEED_ENABLED", "true")
	t.Setenv("MEDIALINK_FEED_FETCH_TIMEOUT", "0s")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_FEED_FETCH_TIMEOUT") {
		t.Fatalf("expected MEDIALINK_FEED_FETCH_TIMEOUT error, got %v", err)
	}
}

func TestFeedRejectsZeroMaxBodyBytes(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)
	t.Setenv("MEDIALINK_FEED_ENABLED", "true")
	t.Setenv("MEDIALINK_FEED_MAX_BODY_BYTES", "0")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_FEED_MAX_BODY_BYTES") {
		t.Fatalf("expected MEDIALINK_FEED_MAX_BODY_BYTES error, got %v", err)
	}
}

func TestFeedRejectsZeroMaxEntries(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)
	t.Setenv("MEDIALINK_FEED_ENABLED", "true")
	t.Setenv("MEDIALINK_FEED_MAX_ENTRIES", "0")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_FEED_MAX_ENTRIES") {
		t.Fatalf("expected MEDIALINK_FEED_MAX_ENTRIES error, got %v", err)
	}
}

func TestFeedRejectsEmptyInboxTag(t *testing.T) {
	clearPGEnv(t)
	clearFeedEnv(t)
	t.Setenv("MEDIALINK_FEED_ENABLED", "true")
	t.Setenv("MEDIALINK_FEED_INBOX_TAG", "   ")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "MEDIALINK_FEED_INBOX_TAG") {
		t.Fatalf("expected MEDIALINK_FEED_INBOX_TAG error, got %v", err)
	}
}

// TestFeedDisabledSkipsValidation pins the contract that a half-configured
// but switched-off feed must not stop the app from starting.
func TestFeedDisabledSkipsValidation(t *testing.T) {
	for _, enabled := range []string{"false", ""} {
		t.Run("enabled="+enabled, func(t *testing.T) {
			clearPGEnv(t)
			clearFeedEnv(t)
			t.Setenv("MEDIALINK_FEED_ENABLED", enabled)
			t.Setenv("MEDIALINK_FEED_INTERVAL", "0s")
			t.Setenv("MEDIALINK_FEED_FETCH_TIMEOUT", "0s")
			t.Setenv("MEDIALINK_FEED_MAX_BODY_BYTES", "0")
			t.Setenv("MEDIALINK_FEED_MAX_ENTRIES", "0")
			t.Setenv("MEDIALINK_FEED_INBOX_TAG", "   ")

			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load with the feed poller disabled must succeed, got %v", err)
			}
			if cfg.HasFeeds() {
				t.Fatal("HasFeeds should be false")
			}
		})
	}
}

func TestQueueMarkDoneDefaultsOff(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_QUEUE_MARK_DONE", "")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.QueueMarkDone {
		t.Fatal("QueueMarkDone should default to false")
	}
}

func TestQueueMarkDoneEnabled(t *testing.T) {
	clearPGEnv(t)
	t.Setenv("MEDIALINK_QUEUE_MARK_DONE", "true")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.QueueMarkDone {
		t.Fatal("QueueMarkDone should be true when MEDIALINK_QUEUE_MARK_DONE=true")
	}
}

// clearDatabaseURL truly unsets DATABASE_URL and restores it afterwards.
//
// The URL fallback must be absent for the "neither set" case, so an empty
// value would not be enough: the surrounding shell may define it.
func clearDatabaseURL(t *testing.T) {
	t.Helper()
	previous, had := os.LookupEnv("DATABASE_URL")
	if err := os.Unsetenv("DATABASE_URL"); err != nil {
		t.Fatalf("unset DATABASE_URL: %v", err)
	}
	t.Cleanup(func() {
		if had {
			_ = os.Setenv("DATABASE_URL", previous)
		} else {
			_ = os.Unsetenv("DATABASE_URL")
		}
	})
}

func TestPGURLPrefersAppConfigOverDatabaseURL(t *testing.T) {
	clearPGEnv(t)
	clearDatabaseURL(t)
	t.Setenv("MEDIALINK_PG_URL", "postgresql://app:apppass@app.example:5432/appdb")
	t.Setenv("DATABASE_URL", "postgresql://platform:platformpass@platform.example:12345/platformdb")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PGURL != "postgresql://app:apppass@app.example:5432/appdb" {
		t.Fatalf("PGURL = %q, want the MEDIALINK_PG_URL value", cfg.PGURL)
	}
}

func TestPGURLFallsBackToDatabaseURL(t *testing.T) {
	clearPGEnv(t)
	clearDatabaseURL(t)
	url := "postgresql://avnadmin:secret@pg.example.com:12345/media?sslmode=require"
	t.Setenv("DATABASE_URL", url)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PGURL != url {
		t.Fatalf("PGURL = %q, want %q", cfg.PGURL, url)
	}
}

func TestPGURLEmptyWithoutEitherSource(t *testing.T) {
	clearPGEnv(t)
	clearDatabaseURL(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PGURL != "" {
		t.Fatalf("PGURL = %q, want empty", cfg.PGURL)
	}
}

func TestDatabaseURLKeepsComponentsWhilePGUserOverrides(t *testing.T) {
	clearPGEnv(t)
	clearDatabaseURL(t)
	t.Setenv("MEDIALINK_DB_DRIVER", "postgres")
	t.Setenv("DATABASE_URL", "postgresql://avnadmin:secret@pg.example.com:12345/media?sslmode=require")
	t.Setenv("MEDIALINK_PG_USER", "media")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	dsn, err := cfg.PostgresDSN()
	if err != nil {
		t.Fatalf("PostgresDSN: %v", err)
	}
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	if parsed.User.Username() != "media" || parsed.Hostname() != "pg.example.com" || parsed.Port() != "12345" {
		t.Fatalf("override result = %s", dsn)
	}
	password, ok := parsed.User.Password()
	if !ok || password != "secret" {
		t.Fatalf("password not preserved from DATABASE_URL: %q %v", password, ok)
	}
	if parsed.Path != "/media" || parsed.Query().Get("sslmode") != "require" {
		t.Fatalf("URL fields lost: %s", dsn)
	}
}
