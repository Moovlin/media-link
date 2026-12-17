package api_test

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/media-link/media-link/internal/api"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store/opener"
)

// logTestEnv mirrors TestChangesRequestLogging: the server is built manually
// with a capturing logger because newTestEnv discards log output.
type logTestEnv struct {
	handler http.Handler
	token   string
	logs    *bytes.Buffer
}

func newLogTestEnv(t *testing.T, trusted []*net.IPNet) *logTestEnv {
	t.Helper()
	cfg := &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(tempDir(t), "test.db"),
		AuthStrategies:       []string{"token"},
		MetadataFetchEnabled: false,
		TrustedProxies:       trusted,
	}
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	st, err := opener.Open(context.Background(), cfg, logger)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	raw, hash, prefix, err := auth.Generate()
	if err != nil {
		t.Fatalf("generate token: %v", err)
	}
	if err := st.CreateToken(context.Background(), &model.Token{
		Name: "test", Prefix: prefix, TokenHash: hash, Scopes: []string{"read", "write"},
	}); err != nil {
		t.Fatalf("create token: %v", err)
	}

	server, err := api.New(cfg, st, metadata.New(cfg, logger), auth.New(st, cfg, logger), logger, nil)
	if err != nil {
		t.Fatalf("build server: %v", err)
	}
	return &logTestEnv{handler: server.Handler, token: raw, logs: &logs}
}

func (e *logTestEnv) requestLine(t *testing.T) string {
	t.Helper()
	out := e.logs.String()
	for _, line := range strings.Split(out, "\n") {
		if strings.Contains(line, "msg=request") {
			return line
		}
	}
	t.Fatalf("no request log line found:\n%s", out)
	return ""
}

func TestRequestLogRecordsPeerAndForwardedIP(t *testing.T) {
	env := newLogTestEnv(t, nil)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/items", nil)
	req.Header.Set("Authorization", "Bearer "+env.token)
	req.Header.Set("X-Forwarded-For", "203.0.113.7")
	rec := httptest.NewRecorder()
	env.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	line := env.requestLine(t)
	for _, want := range []string{
		"peer_ip=192.0.2.1",
		"client_ip=192.0.2.1",
		"xff=203.0.113.7",
		"xff_trusted=false",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("request log missing %q: %s", want, line)
		}
	}
	if strings.Contains(line, "client_ip=203.0.113.7") {
		t.Errorf("untrusted peer's forwarded header was believed: %s", line)
	}
}

func TestRequestLogTrustsForwardedFromTrustedProxy(t *testing.T) {
	_, trusted, err := net.ParseCIDR("192.0.2.0/24")
	if err != nil {
		t.Fatalf("ParseCIDR: %v", err)
	}
	env := newLogTestEnv(t, []*net.IPNet{trusted})
	req := httptest.NewRequest(http.MethodGet, "/api/v1/items", nil)
	req.Header.Set("Authorization", "Bearer "+env.token)
	req.Header.Set("X-Forwarded-For", "203.0.113.7")
	rec := httptest.NewRecorder()
	env.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	line := env.requestLine(t)
	for _, want := range []string{
		"peer_ip=192.0.2.1",
		"client_ip=203.0.113.7",
		"xff=203.0.113.7",
		"xff_trusted=true",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("request log missing %q: %s", want, line)
		}
	}
}

func TestRequestLogRecordsClientMetadata(t *testing.T) {
	env := newLogTestEnv(t, nil)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/items", nil)
	req.Header.Set("Authorization", "Bearer "+env.token)
	req.Header.Set("User-Agent", "unit-test-agent")
	req.Header.Set("Referer", "https://example.test/page")
	req.Header.Set("Origin", "https://example.test")
	rec := httptest.NewRecorder()
	env.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	line := env.requestLine(t)
	for _, want := range []string{
		"user_agent=unit-test-agent",
		"referer=https://example.test/page",
		"origin=https://example.test",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("request log missing %q: %s", want, line)
		}
	}
}

func TestRequestLogRecordsRequestID(t *testing.T) {
	env := newLogTestEnv(t, nil)
	do := func(inboundID string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/items", nil)
		req.Header.Set("Authorization", "Bearer "+env.token)
		if inboundID != "" {
			req.Header.Set("X-Request-Id", inboundID)
		}
		rec := httptest.NewRecorder()
		env.handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
		}
		return rec
	}

	env.logs.Reset()
	rec := do("")
	generated := rec.Header().Get("X-Request-Id")
	if generated == "" {
		t.Fatal("response is missing X-Request-Id header")
	}
	if line := env.requestLine(t); !strings.Contains(line, "request_id="+generated) {
		t.Errorf("request log missing request_id=%s: %s", generated, line)
	}

	env.logs.Reset()
	rec = do("abc123")
	if got := rec.Header().Get("X-Request-Id"); got != "abc123" {
		t.Errorf("response X-Request-Id = %q, want inbound value %q", got, "abc123")
	}
	if line := env.requestLine(t); !strings.Contains(line, "request_id=abc123") {
		t.Errorf("request log missing request_id=abc123: %s", line)
	}
}

func TestRejectedRequestIsLoggedAsWarning(t *testing.T) {
	env := newLogTestEnv(t, nil)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/items", nil)
	rec := httptest.NewRecorder()
	env.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", rec.Code, rec.Body.String())
	}

	line := env.requestLine(t)
	for _, want := range []string{"level=WARN", "status=401"} {
		if !strings.Contains(line, want) {
			t.Errorf("request log missing %q: %s", want, line)
		}
	}
}
