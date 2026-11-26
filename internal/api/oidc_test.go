package api_test

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/api"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/oidc"
	"github.com/media-link/media-link/internal/store/opener"
)

// fakeOIDCProvider is the minimum OIDC provider needed by the authorization
// code + PKCE flow: discovery, JWKS, token, userinfo and end-session.
type fakeOIDCProvider struct {
	server    *httptest.Server
	issuer    string
	key       *rsa.PrivateKey
	mu        sync.Mutex
	challenge string
	nonce     string
}

func newFakeOIDCProvider(t *testing.T) *fakeOIDCProvider {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	p := &fakeOIDCProvider{key: key}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{
			"issuer":                                p.issuer,
			"authorization_endpoint":                p.issuer + "/authorize",
			"token_endpoint":                        p.issuer + "/token",
			"jwks_uri":                              p.issuer + "/keys",
			"userinfo_endpoint":                     p.issuer + "/userinfo",
			"end_session_endpoint":                  p.issuer + "/end-session",
			"response_types_supported":              []string{"code"},
			"subject_types_supported":               []string{"public"},
			"scopes_supported":                      []string{"openid", "profile", "email"},
			"id_token_signing_alg_values_supported": []string{"RS256"},
		})
	})
	mux.HandleFunc("GET /keys", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{"keys": []any{map[string]any{
			"kty": "RSA", "kid": "test-key", "use": "sig", "alg": "RS256",
			"n": base64.RawURLEncoding.EncodeToString(p.key.PublicKey.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(p.key.PublicKey.E)).Bytes()),
		}}})
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
		p.mu.Lock()
		wantChallenge, wantNonce := p.challenge, p.nonce
		p.mu.Unlock()
		if base64.RawURLEncoding.EncodeToString(sum[:]) != wantChallenge {
			http.Error(w, "PKCE verifier mismatch", http.StatusBadRequest)
			return
		}
		now := time.Now()
		idToken := p.sign(t, map[string]any{
			"iss": p.issuer, "aud": "media-link", "sub": "user-123",
			"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(), "nonce": wantNonce,
			"email": "owner@example.com", "name": "Owner",
		})
		writeJSON(w, map[string]any{
			"access_token": "access-token", "token_type": "Bearer",
			"expires_in": 3600, "id_token": idToken,
		})
	})
	mux.HandleFunc("GET /userinfo", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer access-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		writeJSON(w, map[string]any{
			"sub": "user-123", "email": "owner@example.com", "name": "Owner",
		})
	})
	mux.HandleFunc("GET /end-session", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	p.server = httptest.NewServer(mux)
	p.issuer = p.server.URL
	t.Cleanup(p.server.Close)
	return p
}

func (p *fakeOIDCProvider) sign(t *testing.T, claims map[string]any) string {
	t.Helper()
	header, err := json.Marshal(map[string]string{"alg": "RS256", "kid": "test-key", "typ": "JWT"})
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	input := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
	sum := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, p.key, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return input + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func (p *fakeOIDCProvider) setFlow(challenge, nonce string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.challenge, p.nonce = challenge, nonce
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func cookieValue(t *testing.T, cookies []*http.Cookie, name string) *http.Cookie {
	t.Helper()
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("cookie %q not found", name)
	return nil
}

func TestOIDCEndToEndFlow(t *testing.T) {
	provider := newFakeOIDCProvider(t)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(t.TempDir(), "test.db"),
		AuthStrategies:       []string{"token", "oidc"},
		MetadataFetchEnabled: false,
		MetadataFetchTimeout: time.Second,
		MetadataMaxBodyBytes: 1 << 20,
		OIDCIssuer:           provider.issuer,
		OIDCClientID:         "media-link",
		OIDCClientSecret:     "secret",
		OIDCRedirectURL:      "http://example.com/auth/oidc/callback",
		OIDCScopes:           []string{"openid", "profile", "email"},
		SessionCookieName:    "ml_session",
		SessionDuration:      time.Hour,
		SessionSameSite:      "lax",
	}
	ctx := context.Background()
	st, err := opener.Open(ctx, cfg, logger)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	client, err := oidc.NewClient(ctx, cfg.OIDCIssuer, cfg.OIDCClientID, cfg.OIDCClientSecret, cfg.OIDCRedirectURL, cfg.OIDCScopes)
	if err != nil {
		t.Fatalf("oidc client: %v", err)
	}
	defer client.Close()
	srv, err := api.New(cfg, st, metadata.New(cfg, logger), auth.New(st, cfg, logger), logger, client)
	if err != nil {
		t.Fatalf("build server: %v", err)
	}
	h := srv.Handler

	// 1. Login redirects to the provider with PKCE + nonce and keeps the
	// sanitized return path in a short-lived cookie.
	login := httptest.NewRecorder()
	h.ServeHTTP(login, httptest.NewRequest(http.MethodGet, "http://example.com/auth/oidc/login?redirect=/tags", nil))
	if login.Code != http.StatusSeeOther {
		t.Fatalf("login status = %d: %s", login.Code, login.Body.String())
	}
	location, err := url.Parse(login.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse login location: %v", err)
	}
	state := location.Query().Get("state")
	nonce := location.Query().Get("nonce")
	challenge := location.Query().Get("code_challenge")
	if state == "" || nonce == "" || challenge == "" || location.Query().Get("code_challenge_method") != "S256" {
		t.Fatalf("authorize URL missing PKCE/nonce params: %s", location.String())
	}
	if location.Query().Get("redirect_uri") != cfg.OIDCRedirectURL || !strings.Contains(location.Query().Get("scope"), "openid") {
		t.Fatalf("authorize URL = %s", location.String())
	}
	redirectCookie := cookieValue(t, login.Result().Cookies(), "oidc_redirect")
	provider.setFlow(challenge, nonce)

	// 2. Callback exchanges the code, verifies the ID token and creates a
	// session whose cookie is HttpOnly and uses the configured attributes.
	callbackReq := httptest.NewRequest(http.MethodGet, "http://example.com/auth/oidc/callback?code=abc&state="+url.QueryEscape(state), nil)
	callbackReq.AddCookie(redirectCookie)
	callback := httptest.NewRecorder()
	h.ServeHTTP(callback, callbackReq)
	if callback.Code != http.StatusSeeOther {
		t.Fatalf("callback status = %d: %s", callback.Code, callback.Body.String())
	}
	if callback.Header().Get("Location") != "/tags" {
		t.Fatalf("callback redirect = %q, want /tags", callback.Header().Get("Location"))
	}
	sessionCookie := cookieValue(t, callback.Result().Cookies(), "ml_session")
	if sessionCookie.Value == "" || !sessionCookie.HttpOnly || sessionCookie.Secure || sessionCookie.SameSite != http.SameSiteLaxMode || sessionCookie.MaxAge != 3600 {
		t.Fatalf("session cookie = %+v", sessionCookie)
	}

	// 3. The session authenticates the API without any ml_ token.
	meReq := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	meReq.AddCookie(sessionCookie)
	me := httptest.NewRecorder()
	h.ServeHTTP(me, meReq)
	if me.Code != http.StatusOK {
		t.Fatalf("me status = %d: %s", me.Code, me.Body.String())
	}
	var principal map[string]any
	if err := json.Unmarshal(me.Body.Bytes(), &principal); err != nil {
		t.Fatal(err)
	}
	if principal["subject"] != "owner@example.com" || principal["source"] != "oidc" {
		t.Fatalf("me = %v", principal)
	}

	// 4. CSRF: cookie-authenticated writes require the app's Origin.
	forbidden := httptest.NewRecorder()
	csrfReq := httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/tags", strings.NewReader(`{"name":"csrf"}`))
	csrfReq.Header.Set("Content-Type", "application/json")
	csrfReq.Header.Set("Origin", "http://evil.example")
	csrfReq.AddCookie(sessionCookie)
	h.ServeHTTP(forbidden, csrfReq)
	if forbidden.Code != http.StatusForbidden {
		t.Fatalf("cross-site write status = %d, want 403", forbidden.Code)
	}

	allowed := httptest.NewRecorder()
	csrfReq = httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/tags", strings.NewReader(`{"name":"ok"}`))
	csrfReq.Header.Set("Content-Type", "application/json")
	csrfReq.Header.Set("Origin", "http://example.com")
	csrfReq.AddCookie(sessionCookie)
	h.ServeHTTP(allowed, csrfReq)
	if allowed.Code != http.StatusCreated {
		t.Fatalf("same-origin write status = %d: %s", allowed.Code, allowed.Body.String())
	}

	// 5. State is single use: replaying the callback fails.
	replay := httptest.NewRecorder()
	h.ServeHTTP(replay, httptest.NewRequest(http.MethodGet, "http://example.com/auth/oidc/callback?code=abc&state="+url.QueryEscape(state), nil))
	if replay.Code != http.StatusBadRequest {
		t.Fatalf("replay status = %d, want 400", replay.Code)
	}

	// 6. Logout removes the session and sends the browser to Pocket ID's
	// end-session endpoint with the ID token hint.
	logoutReq := httptest.NewRequest(http.MethodPost, "http://example.com/auth/oidc/logout", nil)
	logoutReq.Header.Set("Origin", "http://example.com")
	logoutReq.AddCookie(sessionCookie)
	logout := httptest.NewRecorder()
	h.ServeHTTP(logout, logoutReq)
	if logout.Code != http.StatusSeeOther {
		t.Fatalf("logout status = %d: %s", logout.Code, logout.Body.String())
	}
	endLocation := logout.Header().Get("Location")
	if !strings.HasPrefix(endLocation, provider.issuer+"/end-session?") ||
		!strings.Contains(endLocation, "id_token_hint=") ||
		!strings.Contains(endLocation, "post_logout_redirect_uri=http%3A%2F%2Fexample.com%2F") {
		t.Fatalf("logout location = %q", endLocation)
	}
	cleared := cookieValue(t, logout.Result().Cookies(), "ml_session")
	if cleared.MaxAge >= 0 {
		t.Fatalf("session cookie was not cleared: %+v", cleared)
	}

	afterReq := httptest.NewRequest(http.MethodGet, "http://example.com/api/v1/me", nil)
	afterReq.AddCookie(sessionCookie)
	after := httptest.NewRecorder()
	h.ServeHTTP(after, afterReq)
	if after.Code != http.StatusUnauthorized {
		t.Fatalf("me after logout status = %d, want 401", after.Code)
	}
}
