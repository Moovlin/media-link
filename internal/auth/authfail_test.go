package auth

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func captureLogger(buf *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// TestAuthFailureIsLoggedWithCallerIP pins the audit record emitted when a
// request behind Middleware is rejected: it must be a WARN auth event carrying
// the failure reason and the caller's network identity, and a forwarded value
// from an untrusted peer must be recorded without being believed.
func TestAuthFailureIsLoggedWithCallerIP(t *testing.T) {
	var logs bytes.Buffer
	cfg := sessionConfig()
	cfg.AuthStrategies = []string{"token"}
	cfg.TrustedProxies = nil
	a := New(&sessionTestStore{}, cfg, captureLogger(&logs))
	h := a.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	authLogLine := func(out string) string {
		for _, line := range strings.Split(out, "\n") {
			if strings.Contains(line, "msg=auth ") {
				return line
			}
		}
		return ""
	}

	// Missing credentials.
	logs.Reset()
	req := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	req.RemoteAddr = "203.0.113.5:41234"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing credentials status = %d, want 401", rec.Code)
	}
	line := authLogLine(logs.String())
	for _, want := range []string{
		"level=WARN",
		"event=auth_failure",
		"reason=missing_credentials",
		"ip=203.0.113.5",
		"peer_ip=203.0.113.5",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("missing-credentials auth record = %q, want %q", line, want)
		}
	}

	// Invalid Bearer token.
	logs.Reset()
	req = httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	req.RemoteAddr = "203.0.113.5:41234"
	req.Header.Set("Authorization", "Bearer not-a-valid-token")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("invalid credentials status = %d, want 401", rec.Code)
	}
	line = authLogLine(logs.String())
	if !strings.Contains(line, "reason=invalid_credentials") {
		t.Errorf("invalid-credentials auth record = %q, want reason=invalid_credentials", line)
	}

	// Forwarded header from an untrusted peer is recorded but not believed.
	logs.Reset()
	req = httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	req.RemoteAddr = "203.0.113.5:41234"
	req.Header.Set("X-Forwarded-For", "198.51.100.9")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("forwarded untrusted status = %d, want 401", rec.Code)
	}
	line = authLogLine(logs.String())
	for _, want := range []string{
		"peer_ip=203.0.113.5",
		"ip=203.0.113.5",
		"xff=198.51.100.9",
		"xff_trusted=false",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("untrusted-forwarded auth record = %q, want %q", line, want)
		}
	}
	if strings.Contains(line, "ip=198.51.100.9") {
		t.Errorf("untrusted-forwarded auth record = %q, must not attribute ip to forwarded value", line)
	}
}
