package config

import (
	"net/url"
	"strings"
	"testing"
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
