package auth

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

type sessionTestStore struct {
	store.Store // unused methods are never called by these tests
	session     *model.Session
	getErr      error
	touches     int
}

func (s *sessionTestStore) GetSession(_ context.Context, _ string) (*model.Session, error) {
	return s.session, s.getErr
}

func (s *sessionTestStore) TouchSession(_ context.Context, _ string, _ time.Time) error {
	s.touches++
	return nil
}

func sessionConfig() *config.Config {
	return &config.Config{
		AuthStrategies:    []string{"oidc"},
		SessionCookieName: "ml_session",
		SessionSecure:     false,
		SessionSameSite:   "lax",
		SessionDuration:   time.Hour,
	}
}

func validSession() *model.Session {
	return &model.Session{
		ID:          "session-id",
		Subject:     "owner@example.com",
		PrincipalID: "user-123",
		ExpiresAt:   time.Now().UTC().Add(time.Hour).Format(time.RFC3339Nano),
	}
}

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestOIDCSessionPrincipal(t *testing.T) {
	st := &sessionTestStore{session: validSession()}
	a := New(st, sessionConfig(), testLogger())
	var got *Principal
	h := a.Middleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		got, _ = FromContext(r.Context())
	}))

	req := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	req.AddCookie(&http.Cookie{Name: "ml_session", Value: "session-id"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK || got == nil {
		t.Fatalf("status = %d, principal = %+v", rec.Code, got)
	}
	if got.ID != "oidc:user-123" || got.Source != "oidc" || got.Subject != "owner@example.com" {
		t.Fatalf("principal = %+v", got)
	}
	if st.touches != 1 {
		t.Fatalf("TouchSession calls = %d, want 1", st.touches)
	}
}

func TestExpiredSessionIsRejectedAndCookieCleared(t *testing.T) {
	expired := validSession()
	expired.ExpiresAt = time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano)
	st := &sessionTestStore{session: expired}
	a := New(st, sessionConfig(), testLogger())

	called := false
	h := a.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	req := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	req.AddCookie(&http.Cookie{Name: "ml_session", Value: "session-id"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized || called {
		t.Fatalf("status = %d, handler called = %v", rec.Code, called)
	}
	var cleared bool
	for _, c := range rec.Result().Cookies() {
		if c.Name == "ml_session" && c.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Fatal("expired session cookie was not cleared")
	}
}

func TestOptionalAuthNeverRejects(t *testing.T) {
	cfg := sessionConfig()
	cfg.AuthStrategies = []string{"oidc"}
	st := &sessionTestStore{session: validSession()}
	a := New(st, cfg, testLogger())

	var got *Principal
	h := a.OptionalAuth(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		got, _ = FromContext(r.Context())
	}))

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://example.com/", nil))
	if rec.Code != http.StatusOK || got != nil {
		t.Fatalf("anonymous: status = %d, principal = %+v", rec.Code, got)
	}

	req := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req.AddCookie(&http.Cookie{Name: "ml_session", Value: "session-id"})
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || got == nil || got.Source != "oidc" {
		t.Fatalf("authenticated: status = %d, principal = %+v", rec.Code, got)
	}
}

func TestCSRFRequiresAppOriginForCookieWrites(t *testing.T) {
	cfg := sessionConfig()
	a := New(&sessionTestStore{session: validSession()}, cfg, testLogger())
	h := a.CSRF(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	cases := []struct {
		name       string
		method     string
		withCookie bool
		headers    map[string]string
		want       int
	}{
		{"cross-site post", http.MethodPost, true, map[string]string{"Origin": "http://evil.example"}, http.StatusForbidden},
		{"same-origin post", http.MethodPost, true, map[string]string{"Origin": "http://example.com"}, http.StatusNoContent},
		{"forwarded https origin", http.MethodPost, true, map[string]string{"Origin": "https://media.example.com", "X-Forwarded-Proto": "https"}, http.StatusNoContent},
		{"same-origin fetch-site", http.MethodPost, true, map[string]string{"Sec-Fetch-Site": "same-origin"}, http.StatusNoContent},
		{"token client without cookie", http.MethodPost, false, map[string]string{"Origin": "http://evil.example"}, http.StatusNoContent},
		{"safe method", http.MethodGet, true, map[string]string{"Origin": "http://evil.example"}, http.StatusNoContent},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "http://example.com/api/v1/items", nil)
			if tc.withCookie {
				req.AddCookie(&http.Cookie{Name: "ml_session", Value: "session-id"})
			}
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			if tc.name == "forwarded https origin" {
				req.Host = "media.example.com"
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d", rec.Code, tc.want)
			}
		})
	}
}
